import { assert, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ProposalId } from '@marimo-hub/core/ids';
import { publishRequestReceipt } from '../testing/publishRequestReceipt';
import { z } from 'zod';
import { sha256Hex } from '@marimo-hub/core/sha256';

import {
	createProposalId,
	createVersionId,
	createSandboxId,
	markSourceControlPublishFailure,
	MAX_VERSIONS,
	NotFoundError,
	paths,
	UnavailableError,
} from '@marimo-hub/core';
import type { SourceControlPublisher, SourceControlRegistry, VersionId } from '@marimo-hub/core';
import {
	ACTOR,
	fakeComputeFrom,
	makeFsSandbox,
	makeGitWorkingTreeSandbox,
	uid,
} from '@marimo-hub/core/testing';
import {
	createInitializedBucket,
	createTestApi,
	expectError,
	expectOk,
	stubSourceControl,
} from '../testing';

const encode = (value: string) => new TextEncoder().encode(value);

describe('change request routes', () => {
	let setup: Awaited<ReturnType<typeof createTestApi>>;
	let projectId: Awaited<ReturnType<typeof setup.deps.services.projects.createProject>>['id'];
	let notebookId: Awaited<
		ReturnType<typeof setup.deps.services.notebooks.synced.create>
	>['meta']['id'];
	let sessionId: Awaited<
		ReturnType<typeof setup.deps.services.sessions.createSession>
	>['session_id'];
	let sourceVersionId: VersionId;
	let sandboxCalls: ReturnType<typeof makeGitWorkingTreeSandbox>['calls'];
	let workspaceFiles: Map<string, Uint8Array>;
	let openChangeRequest: ReturnType<typeof vi.fn<SourceControlPublisher['openChangeRequest']>>;
	let updateChangeRequest: ReturnType<
		typeof vi.fn<NonNullable<SourceControlPublisher['updateChangeRequest']>>
	>;
	const sessionPath = () => `/projects/${projectId}/notebooks/${notebookId}/sessions/${sessionId}`;
	const route = () => `${sessionPath()}/change-requests`;
	const reviewPath = (id: string) => `${sessionPath()}/publish-requests/${id}`;

	beforeEach(async () => {
		const bucket = await createInitializedBucket();
		workspaceFiles = new Map([['dashboard.py', encode('print("after")')]]);
		const { instance, calls } = makeGitWorkingTreeSandbox({
			files: workspaceFiles,
			gitAvailable: false,
		});
		sandboxCalls = calls;
		let nextPullRequestNumber = 17;
		openChangeRequest = vi.fn<SourceControlPublisher['openChangeRequest']>(async (input) => {
			const number = nextPullRequestNumber++;
			return {
				number,
				url: `https://github.com/owner/repo/pull/${number}`,
				headBranch: input.headBranch,
				headCommit: `created-${number}`,
			};
		});
		updateChangeRequest = vi.fn<NonNullable<SourceControlPublisher['updateChangeRequest']>>(
			async (input) => ({ ...input.changeRequest, headCommit: 'updated-head' }),
		);
		const publisher: SourceControlPublisher = {
			provider: 'github',
			openChangeRequest,
			updateChangeRequest,
		};
		setup = createTestApi({
			bucket,
			compute: fakeComputeFrom(instance),
			deps: { sourceControl: stubSourceControl({ publisher }) },
		});
		const project = await setup.deps.services.projects.createProject(
			{ name: 'Dashboards', description: 'd' },
			ACTOR,
		);
		projectId = project.id;
		const created = await setup.deps.services.notebooks.synced.create(
			projectId,
			{
				title: 'Revenue dashboard',
				description: 'from git',
				repo: 'owner/repo',
				branch: 'main',
				root_path: 'apps',
				entry_notebook: 'dashboard.py',
			},
			ACTOR,
		);
		notebookId = created.meta.id;
		await setup.deps.services.notebooks.synced.sync(projectId, notebookId, {
			repo: 'owner/repo',
			branch: 'main',
			root_path: 'apps',
			commit: 'abc123',
			files: [{ path: 'dashboard.py', bytes: encode('print("before")') }],
		});
		const detail = await setup.deps.services.notebooks.getNotebook(projectId, notebookId);
		if (detail.source.type !== 'git' || !detail.source.current_version_id) {
			throw new Error('Expected a synced source');
		}
		sourceVersionId = detail.source.current_version_id;
		const session = await setup.deps.services.sessions.createSession({
			project_id: projectId,
			notebook_id: notebookId,
			user_id: ACTOR,
			sandbox_id: createSandboxId(),
			source_version_id: sourceVersionId,
			publish_request_key_hash: await sha256Hex('mhub_review_test'),
		});
		sessionId = session.session_id;
		await setup.deps.services.sessions.setRunning(projectId, sessionId, 'https://sandbox.example');
	});

	function reviewApi(userId = ACTOR) {
		return createTestApi({
			userId,
			bucket: setup.bucket,
			compute: setup.deps.compute,
			deps: {
				githubPublishActor: 'user',
				sourceControl: {
					...setup.deps.sourceControl!,
					publicationActor: async (_provider, userId) => ({
						kind: 'user',
						verification: 'required',
						userId,
						accountId: '123',
						connectionId: 'conn',
						generation: '1',
					}),
				},
			},
		});
	}

	function submitDraft(
		api: typeof setup,
		key = 'mhub_review_test',
		body = JSON.stringify({ title: 'Agent title', body: 'Agent description' }),
	) {
		return api.app.request(`/api/publish-requests/v1/projects/${projectId}/sessions/${sessionId}`, {
			method: 'POST',
			headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
			body,
		});
	}

	function confirmDraft(api: typeof setup, id: string, edits = { title: 'PR', body: '' }) {
		return api.request('POST', `${reviewPath(id)}/confirm`, edits);
	}

	it('hands off the sandbox draft to an authorized reviewer and publishes once with their edits', async () => {
		const api = reviewApi();
		await expectError(await submitDraft(api, 'mhub_review_wrong'), 401);
		const { id, review_url } = await expectOk(
			await submitDraft(api),
			publishRequestReceipt.parse,
			201,
		);
		expect(new URL(review_url).pathname).toBe(`${sessionPath()}/publish/${id}`);
		const path = reviewPath(id);
		const review = await expectOk(await api.request('GET', path), 'notebooks.publish-requests.get');
		expect(review).toMatchObject({
			title: 'Agent title',
			body: 'Agent description',
			files: [{ path: 'dashboard.py', before: 'print("before")', after: 'print("after")' }],
		});
		expect(openChangeRequest).not.toHaveBeenCalled();
		const edits = { title: 'Reviewed title', body: 'Reviewed body' };
		const confirm = () => confirmDraft(api, id, edits);
		const published = await expectOk(await confirm(), 'notebooks.publish-requests.confirm');
		expect(await expectOk(await confirm())).toEqual(published);
		expect(
			await expectOk(await confirmDraft(api, id, { ...edits, title: 'Different PR' })),
		).toEqual(published);
		expect(await expectOk(await api.request('GET', path))).toEqual({
			state: 'published',
			...published,
		});
		const current = await expectOk(await api.request('GET', sessionPath()), 'sessions.get');
		expect(current.pending_publish_request_id).toBeUndefined();
		expect(openChangeRequest).toHaveBeenCalledOnce();
		expect(openChangeRequest.mock.calls[0][0]).toMatchObject(edits);
		await api.deps.services.sessions.markTerminated(projectId, sessionId);
		expect(await expectOk(await setup.request('GET', path))).toEqual({
			state: 'published',
			...published,
		});
		expect(await expectOk(await confirmDraft(setup, id))).toEqual(published);
		expect(openChangeRequest).toHaveBeenCalledOnce();
		await expectOk(await api.request('DELETE', path));
		await expectError(await api.request('GET', path), 404);
	});

	it.each([
		['malformed JSON', '{'],
		['blank title', JSON.stringify({ title: '  ', body: 'ok' })],
		['oversize title', JSON.stringify({ title: 'x'.repeat(257), body: '' })],
		['oversize description', JSON.stringify({ title: 'ok', body: 'x'.repeat(65537) })],
	])('preserves the pending review after %s', async (_label, body) => {
		const api = reviewApi();
		const { id } = await expectOk(await submitDraft(api), publishRequestReceipt.parse, 201);
		await expectError(await submitDraft(api, 'mhub_review_test', body), 400);
		expect(
			(await api.deps.services.sessions.getSession(projectId, sessionId)).publish_draft?.id,
		).toBe(id);
		expect(openChangeRequest).not.toHaveBeenCalled();
	});

	it('stores large descriptions outside the session and removes a dismissed draft’s text', async () => {
		const api = reviewApi();
		const body = '長'.repeat(65536);
		const { id } = await expectOk(
			await submitDraft(api, undefined, JSON.stringify({ title: 'Large draft', body })),
			publishRequestReceipt.parse,
			201,
		);
		const sessionKey = paths.session(projectId, sessionId);
		const stored = await setup.bucket.get(sessionKey);
		expect(stored!.size).toBeLessThan(4096);
		expect(await stored!.text()).not.toContain(body);
		expect(await expectOk(await api.request('GET', reviewPath(id)))).toMatchObject({ body });
		const prefix = paths.project(projectId).notebook(notebookId).publishRequestPrefix(id);
		expect((await setup.bucket.list({ prefix })).objects).toHaveLength(1);
		await expectOk(await api.request('DELETE', reviewPath(id)));
		expect((await setup.bucket.list({ prefix })).objects).toHaveLength(0);
	});

	it('removes PR text from a confirmation that races with dismissal', async () => {
		const api = reviewApi();
		const { id } = await expectOk(await submitDraft(api), publishRequestReceipt.parse, 201);
		const prefix = paths.project(projectId).notebook(notebookId).publishRequestPrefix(id);
		const put = setup.bucket.put.bind(setup.bucket);
		vi.spyOn(setup.bucket, 'put').mockImplementation(async (key, value, options) => {
			if (key.startsWith(prefix)) await expectOk(await api.request('DELETE', reviewPath(id)));
			return put(key, value, options);
		});
		await expectError(await confirmDraft(api, id), 409);
		expect((await setup.bucket.list({ prefix })).objects).toHaveLength(0);
		expect(openChangeRequest).not.toHaveBeenCalled();
	});

	it('hashes changes in the sandbox and omits oversized diff bodies', async () => {
		const api = reviewApi();
		workspaceFiles.set('dashboard.py', new Uint8Array(300_000).fill(65));
		const { id } = await expectOk(await submitDraft(api), publishRequestReceipt.parse, 201);
		const isRead = (command: string) => command.includes('allow_missing =');
		expect(sandboxCalls.exec.some(isRead)).toBe(false);
		expect(sandboxCalls.exec.some((cmd) => cmd.includes('hashlib.sha256'))).toBe(true);
		expect(await expectOk(await api.request('GET', reviewPath(id)))).toMatchObject({
			files: [{ after: null, sha256: expect.any(String) }],
		});
		expect(sandboxCalls.exec.some(isRead)).toBe(false);
	});

	it('allows a second manager to view and publish after GitHub rejects the first reviewer', async () => {
		const api = reviewApi();
		const manager = uid('second-manager');
		await api.deps.services.projects.addMember(projectId, { user_id: manager }, 'manager', ACTOR);
		const other = reviewApi(manager);
		const { id } = await expectOk(await submitDraft(api), publishRequestReceipt.parse, 201);
		openChangeRequest.mockRejectedValueOnce(
			markSourceControlPublishFailure(new UnavailableError('GitHub denied the push'), {
				provider: 'github',
				stage: 'push',
				status: 403,
			}),
		);
		await expectError(await confirmDraft(api, id), 503);
		const reads = vi.spyOn(other.deps.services.proposals, 'getReusableProposal');
		expect(await expectOk(await other.request('GET', reviewPath(id)))).toMatchObject({
			state: 'pending',
		});
		expect(reads).not.toHaveBeenCalled();
		await expectOk(await confirmDraft(other, id));
		expect(openChangeRequest.mock.calls[1][0].headBranch).toBe(
			openChangeRequest.mock.calls[0][0].headBranch,
		);
	});

	it('shares verified commits across reviewers only for the same publish request', async () => {
		const first = reviewApi();
		const { id } = await expectOk(await submitDraft(first), publishRequestReceipt.parse, 201);
		const head = 'a'.repeat(40);
		const prepared = 'b'.repeat(40);
		for (const [actor, commit] of [
			[ACTOR, head],
			[uid('bob'), prepared],
		] as const) {
			if (actor !== ACTOR)
				await first.deps.services.projects.addMember(
					projectId,
					{ user_id: actor },
					'manager',
					ACTOR,
				);
			openChangeRequest.mockImplementationOnce(async ({ verifiedCommits }) => {
				await verifiedCommits!.add(commit);
				throw new UnavailableError('PR response lost');
			});
			await expectError(await confirmDraft(reviewApi(actor), id), 503);
		}
		const third = uid('carol');
		await first.deps.services.projects.addMember(projectId, { user_id: third }, 'manager', ACTOR);
		const reviewer = reviewApi(third);
		const publish = openChangeRequest.getMockImplementation()!;
		openChangeRequest.mockImplementationOnce(async (input) => {
			expect(await input.verifiedCommits!.has(head)).toBe(true);
			expect(await input.verifiedCommits!.has(prepared)).toBe(true);
			return { ...(await publish(input)), headCommit: head };
		});
		await expectOk(await confirmDraft(reviewer, id));
		const { id: next } = await expectOk(await submitDraft(first), publishRequestReceipt.parse, 201);
		openChangeRequest.mockImplementationOnce(async (input) => {
			expect(await input.verifiedCommits!.has(head)).toBe(false);
			return publish(input);
		});
		await expectOk(await confirmDraft(first, next));
	});

	it('fences an abandoned attempt after another reviewer takes over', async () => {
		const api = reviewApi();
		const { id } = await expectOk(await submitDraft(api), publishRequestReceipt.parse, 201);
		const sessions = api.deps.services.sessions;
		const text = { title: 'Review', body: '' };
		const a = await sessions.claimPublishRequest(projectId, sessionId, id, ACTOR, text);
		vi.spyOn(Date, 'now').mockReturnValue(a.attempt!.until + 1);
		const next = await sessions.claimPublishRequest(projectId, sessionId, id, uid('manager'), text);
		await expect(
			sessions.updatePublishAttempt(projectId, sessionId, a.attempt!.id, 'check'),
		).rejects.toThrow();
		await sessions.updatePublishAttempt(projectId, sessionId, a.attempt!.id, 'release');
		expect((await sessions.getSession(projectId, sessionId)).publish_draft?.attempt).toEqual(
			next.attempt,
		);
	});

	it('ignores late dismissal of a replaced draft and rejects confirmation after dismissal', async () => {
		const api = reviewApi();
		const { id: first } = await expectOk(await submitDraft(api), publishRequestReceipt.parse, 201);
		const { id: second } = await expectOk(await submitDraft(api), publishRequestReceipt.parse, 201);
		await expectOk(await api.request('DELETE', reviewPath(first)));
		await expectOk(await api.request('GET', reviewPath(second)));
		await expectError(await confirmDraft(api, first), 404);
		await expectOk(await api.request('DELETE', reviewPath(second)));
		await expectError(await confirmDraft(api, second), 404);
		expect(openChangeRequest).not.toHaveBeenCalled();
	});

	it('rejects replacement and dismissal during dispatch and preserves the published receipt', async () => {
		const api = reviewApi();
		const { id } = await expectOk(await submitDraft(api), publishRequestReceipt.parse, 201);
		const open = openChangeRequest.getMockImplementation()!;
		openChangeRequest.mockImplementationOnce(async (input) => {
			await expectError(await submitDraft(api), 409);
			await expectError(await api.request('DELETE', reviewPath(id)), 409);
			return open(input);
		});
		const published = await expectOk(
			await confirmDraft(api, id),
			'notebooks.publish-requests.confirm',
		);
		expect(await expectOk(await api.request('GET', reviewPath(id)))).toEqual({
			state: 'published',
			...published,
		});
		await expectOk(await submitDraft(api), 201);
	});

	it('rejects a submission captured before a confirmation started or advanced the working baseline', async () => {
		const api = reviewApi();
		const { id } = await expectOk(await submitDraft(api), publishRequestReceipt.parse, 201);
		const sessions = api.deps.services.sessions;
		const before = await sessions.getSession(projectId, sessionId);
		const replacement = {
			id: crypto.randomUUID(),
			digest: before.publish_draft!.digest,
			title: 'Next',
			body: 'Next draft',
		};
		const claimed = await sessions.claimPublishRequest(
			projectId,
			sessionId,
			id,
			ACTOR,
			{ title: 'PR', body: '' },
			true,
		);
		await expect(sessions.replacePublishRequest(before, replacement)).rejects.toThrow('running');
		await sessions.acknowledgeWorkingBranchSave(
			projectId,
			sessionId,
			notebookId,
			sourceVersionId,
			createVersionId(),
		);
		await sessions.updatePublishAttempt(projectId, sessionId, claimed.attempt!.id, {
			pull_request_url: 'https://github.com/owner/repo/pull/1',
		});
		await expect(sessions.replacePublishRequest(before, replacement)).rejects.toThrow(
			'working branch changed',
		);
		const prefix = paths
			.project(projectId)
			.notebook(notebookId)
			.publishRequestPrefix(replacement.id);
		expect((await setup.bucket.list({ prefix })).objects).toHaveLength(0);
		expect((await sessions.getSession(projectId, sessionId)).publish_draft?.id).toBe(id);
	});

	it('renews the current attempt before a slow step', async () => {
		const api = reviewApi();
		const { id } = await expectOk(await submitDraft(api), publishRequestReceipt.parse, 201);
		const sessions = api.deps.services.sessions;
		const text = { title: 'PR', body: '' };
		const draft = await sessions.claimPublishRequest(projectId, sessionId, id, ACTOR, text);
		const attempt = draft.attempt!;
		const clock = vi.spyOn(Date, 'now').mockReturnValue(attempt.until - 61_000);
		await sessions.updatePublishAttempt(projectId, sessionId, attempt.id, 'check');
		clock.mockReturnValue(attempt.until + 1);
		await expect(
			sessions.claimPublishRequest(projectId, sessionId, id, uid('bob'), text),
		).rejects.toThrow('running');
		await sessions.updatePublishAttempt(projectId, sessionId, attempt.id, 'check');
	});

	it('requires a fresh review when the workspace changes after opening the diff', async () => {
		const api = reviewApi();
		const { id } = await expectOk(await submitDraft(api), publishRequestReceipt.parse, 201);
		const path = reviewPath(id);
		await expectOk(await api.request('GET', path));
		workspaceFiles.set('dashboard.py', encode('print("later")'));
		await expectError(await api.request('GET', path), 409);
		await expectError(await confirmDraft(api, id), 409);
		expect(openChangeRequest).not.toHaveBeenCalled();
		const { id: replacement } = await expectOk(
			await submitDraft(api),
			publishRequestReceipt.parse,
			201,
		);
		const refreshed = await expectOk(
			await api.request('GET', reviewPath(replacement)),
			'notebooks.publish-requests.get',
		);
		expect(replacement).not.toBe(id);
		assert(refreshed.state !== 'published');
		expect(refreshed.files).toMatchObject([{ after: 'print("later")' }]);
	});

	it('rejects a proposal request for an unchanged notebook', async () => {
		workspaceFiles.set('dashboard.py', encode('print("before")'));
		const api = reviewApi();
		await expectError(await submitDraft(api), 409);
		expect(
			(await api.deps.services.sessions.getSession(projectId, sessionId)).publish_draft,
		).toBeUndefined();
		expect(openChangeRequest).not.toHaveBeenCalled();
	});

	it('requires publish permission to dismiss a draft in a shared editor', async () => {
		const api = reviewApi();
		const { id } = await expectOk(await submitDraft(api), publishRequestReceipt.parse, 201);
		const editor = uid('editor');
		await api.deps.services.projects.addMember(projectId, { user_id: editor }, 'editor', ACTOR);
		const other = createTestApi({
			bucket: setup.bucket,
			userId: editor,
			compute: setup.deps.compute,
		});
		const path = reviewPath(id);
		await expectError(await other.request('DELETE', path), 403);
		await expectError(await confirmDraft(other, id), 403);
		await expectOk(await api.request('GET', path));
	});

	it('rejects sandbox submission when personal publication is unavailable', async () => {
		await expectError(await submitDraft(setup), 409);
		expect(
			(await setup.deps.services.sessions.getSession(projectId, sessionId)).publish_draft,
		).toBeUndefined();
	});

	it('rejects sandbox submission and editor confirmation after the session ends', async () => {
		const api = reviewApi();
		const { id } = await expectOk(await submitDraft(api), publishRequestReceipt.parse, 201);
		await expectOk(await api.request('GET', reviewPath(id)));
		await api.deps.services.sessions.markTerminated(projectId, sessionId);
		await expectError(await submitDraft(api), 409);
		await expectError(await api.request('GET', reviewPath(id)), 409);
		await expectError(await confirmDraft(api, id), 409);
		expect(openChangeRequest).not.toHaveBeenCalled();
	});

	it('keeps a confirmed review available to the winner of concurrent reviewer claims', async () => {
		const api = reviewApi();
		const { id } = await expectOk(await submitDraft(api), publishRequestReceipt.parse, 201);
		const path = reviewPath(id);
		await expectOk(await api.request('GET', path));
		const sessions = api.deps.services.sessions;
		const edits = { title: 'Same edits', body: '' };
		const actors = [ACTOR, uid('second-reviewer')];
		const claims = await Promise.allSettled(
			actors.map((actor) => sessions.claimPublishRequest(projectId, sessionId, id, actor, edits)),
		);
		expect(claims.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
		const winner = actors[claims.findIndex((result) => result.status === 'fulfilled')];
		await expect(sessions.dismissPublishRequest(projectId, sessionId, id)).rejects.toThrow(
			'running',
		);
		const stored = (await sessions.getSession(projectId, sessionId)).publish_draft!;
		expect(stored.reviewer).toBe(winner);
		await sessions.updatePublishAttempt(projectId, sessionId, stored.attempt!.id, 'release');
		await sessions.dismissPublishRequest(projectId, sessionId, id);
		expect(openChangeRequest).not.toHaveBeenCalled();
	});

	afterEach(() => {
		vi.restoreAllMocks();
	});

	it('opens a draft change request from the exact session revision', async () => {
		const resolveSourceRevision = vi.spyOn(setup.deps.services.proposals, 'resolveSourceRevision');
		const data = await expectOk(
			await setup.request(
				'POST',
				`/projects/${projectId}/notebooks/${notebookId}/sessions/${sessionId}/change-requests`,
				{},
				{ 'Idempotency-Key': 'open-dashboard-pr' },
			),
			'notebooks.change-requests.open',
			201,
		);

		expect(data.proposal_id).toMatch(/^prop-/);
		expect(data.change_request).toMatchObject({
			provider: 'github',
			number: 17,
			url: 'https://github.com/owner/repo/pull/17',
		});
		expect(openChangeRequest).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({
				repository: 'owner/repo',
				baseBranch: 'main',
				baseCommit: 'abc123',
				draft: true,
				coAuthor: {
					name: ACTOR,
					email: `${ACTOR}@example.com`,
				},
				changes: [expect.objectContaining({ path: 'apps/dashboard.py' })],
			}),
		);
		expect(resolveSourceRevision).toHaveBeenCalledOnce();

		await expectOk(
			await setup.request(
				'POST',
				`/projects/${projectId}/notebooks/${notebookId}/sessions/${sessionId}/change-requests`,
				{},
				{ 'Idempotency-Key': 'open-dashboard-pr' },
			),
			201,
		);
		expect(openChangeRequest).toHaveBeenCalledOnce();
	});

	it('reports entry-notebook inspection invariants with the request reference', async () => {
		const { instance } = makeFsSandbox({ files: { 'other.py': 'print("other")' } });
		const broken = createTestApi({
			bucket: setup.bucket,
			compute: fakeComputeFrom(instance),
			deps: { sourceControl: setup.deps.sourceControl },
		});
		const error = await expectError(
			await broken.request(
				'POST',
				route(),
				{},
				{ 'Idempotency-Key': 'missing-entry', 'X-Request-Id': 'capture-ref' },
			),
			500,
			'INTERNAL_ERROR',
		);

		expect(error).toMatchObject({
			message: 'Internal error — ref capture-ref',
			request_id: 'capture-ref',
		});
	});

	it('replays a recorded response after the publisher is disabled', async () => {
		const headers = { 'Idempotency-Key': 'disabled-after-publish' };
		const first = await expectOk(
			await setup.request('POST', route(), {}, headers),
			'notebooks.change-requests.open',
			201,
		);
		const getPublisher = vi.fn<SourceControlRegistry['getPublisher']>();
		const withoutPublisher = createTestApi({
			bucket: setup.bucket,
			compute: setup.deps.compute,
			deps: { sourceControl: { ...stubSourceControl(), getPublisher } },
		});

		const replay = await expectOk(
			await withoutPublisher.request('POST', route(), {}, headers),
			'notebooks.change-requests.open',
			201,
		);

		expect(replay).toEqual(first);
		expect(getPublisher).not.toHaveBeenCalled();
		expect(openChangeRequest).toHaveBeenCalledOnce();
	});

	it('rejects a reusable proposal owned by another idempotency key', async () => {
		const first = await expectOk(
			await setup.request('POST', route(), {}, { 'Idempotency-Key': 'first-owner' }),
			'notebooks.change-requests.open',
			201,
		);
		const record = await setup.deps.services.proposals.getReusableProposal(
			projectId,
			notebookId,
			ProposalId.parse(first.proposal_id),
		);
		if (!record) throw new Error('Expected a reusable proposal');
		vi.spyOn(setup.deps.services.proposals, 'getReusableProposal').mockResolvedValue(record);

		await expectError(
			await setup.request('POST', route(), {}, { 'Idempotency-Key': 'different-owner' }),
			409,
			'CONFLICT',
		);
		expect(openChangeRequest).toHaveBeenCalledOnce();
	});

	it('preserves unexpected reusable-proposal lookup failures', async () => {
		vi.spyOn(setup.deps.services.proposals, 'getReusableProposal').mockRejectedValue(
			new UnavailableError('Proposal storage is unavailable'),
		);

		await expectError(
			await setup.request('POST', route(), {}, { 'Idempotency-Key': 'lookup-failure' }),
			503,
			'SERVICE_UNAVAILABLE',
		);
		expect(openChangeRequest).not.toHaveBeenCalled();
	});

	it('updates an existing change request or explicitly creates a new one', async () => {
		const initial = await expectOk(
			await setup.request('POST', route(), {}, { 'Idempotency-Key': 'initial-change-request' }),
			'notebooks.change-requests.open',
			201,
		);
		const updated = await expectOk(
			await setup.request(
				'POST',
				route(),
				{ target_proposal_id: initial.proposal_id },
				{ 'Idempotency-Key': 'update-change-request' },
			),
			'notebooks.change-requests.open',
			201,
		);

		expect(updated.proposal_id).not.toBe(initial.proposal_id);
		expect(updated.change_request).toMatchObject({
			number: initial.change_request.number,
			url: initial.change_request.url,
			head_branch: initial.change_request.head_branch,
		});
		expect(updateChangeRequest).toHaveBeenCalledWith(
			expect.objectContaining({
				coAuthor: {
					name: ACTOR,
					email: `${ACTOR}@example.com`,
				},
			}),
		);
		expect(openChangeRequest).toHaveBeenCalledOnce();
		const storedUpdate = await setup.deps.services.proposals.getProposal(
			projectId,
			notebookId,
			updated.proposal_id as ProposalId,
		);
		expect(storedUpdate.proposal.target_proposal_id).toBe(initial.proposal_id);

		const created = await expectOk(
			await setup.request(
				'POST',
				route(),
				{},
				{ 'Idempotency-Key': 'create-another-change-request' },
			),
			'notebooks.change-requests.open',
			201,
		);
		expect(created.change_request.number).toBe(18);
		expect(created.change_request.url).toBe('https://github.com/owner/repo/pull/18');
		expect(created.change_request.head_branch).not.toBe(initial.change_request.head_branch);
		expect(openChangeRequest).toHaveBeenCalledTimes(2);
		const events = await setup.deps.services.events.getEvents(
			new Date().toISOString().slice(0, 10),
		);
		expect(
			events
				.filter((event) => event.event.startsWith('notebook.change_request.'))
				.map((event) => event.event),
		).toEqual([
			'notebook.change_request.open',
			'notebook.change_request.update',
			'notebook.change_request.open',
		]);
	});

	it('recovers a published update when response recording fails and the publisher is disabled', async () => {
		const initial = await expectOk(
			await setup.request(
				'POST',
				route(),
				{},
				{ 'Idempotency-Key': 'initial-before-update-recovery' },
			),
			'notebooks.change-requests.open',
			201,
		);
		vi.spyOn(setup.deps.services.idempotency, 'record').mockRejectedValueOnce(
			new Error('response record unavailable'),
		);
		const headers = { 'Idempotency-Key': 'update-response-record-failure' };
		const body = { target_proposal_id: initial.proposal_id };
		await expectError(await setup.request('POST', route(), body, headers), 500, 'INTERNAL_ERROR');
		expect(updateChangeRequest).toHaveBeenCalledOnce();

		const getPublisher = vi.fn<SourceControlRegistry['getPublisher']>();
		const withoutPublisher = createTestApi({
			bucket: setup.bucket,
			compute: setup.deps.compute,
			deps: { sourceControl: { ...stubSourceControl(), getPublisher } },
		});
		const replay = await expectOk(
			await withoutPublisher.request('POST', route(), body, headers),
			'notebooks.change-requests.open',
			201,
		);

		expect(replay.proposal_id).not.toBe(initial.proposal_id);
		expect(replay.change_request.number).toBe(17);
		expect(getPublisher).not.toHaveBeenCalled();
		expect(updateChangeRequest).toHaveBeenCalledOnce();
	});

	it('rejects a missing update target without calling either provider operation', async () => {
		await expectError(
			await setup.request(
				'POST',
				route(),
				{ target_proposal_id: createProposalId() },
				{ 'Idempotency-Key': 'missing-update-target' },
			),
			404,
			'NOT_FOUND',
		);
		expect(openChangeRequest).not.toHaveBeenCalled();
		expect(updateChangeRequest).not.toHaveBeenCalled();
	});

	it('rejects an update target that has not been published', async () => {
		openChangeRequest.mockRejectedValueOnce(new UnavailableError('GitHub is unavailable'));
		const capture = vi.spyOn(setup.deps.services.proposals, 'captureProposalWithOutcome');
		await expectError(
			await setup.request('POST', route(), {}, { 'Idempotency-Key': 'pending-update-target' }),
			503,
			'SERVICE_UNAVAILABLE',
		);
		const captureResult = capture.mock.results[0];
		if (captureResult?.type !== 'return') throw new Error('Expected proposal capture');
		const { proposal: target } = await captureResult.value;

		await expectError(
			await setup.request(
				'POST',
				route(),
				{ target_proposal_id: target.proposal_id },
				{ 'Idempotency-Key': 'update-pending-target' },
			),
			409,
			'CONFLICT',
		);
		expect(openChangeRequest).toHaveBeenCalledOnce();
		expect(updateChangeRequest).not.toHaveBeenCalled();
	});

	it('recovers a published proposal when response recording failed and its publisher is disabled', async () => {
		const log = vi.spyOn(console, 'log').mockImplementation(() => {});
		const headers = { 'Idempotency-Key': 'disabled-before-response-recorded' };
		vi.spyOn(setup.deps.services.idempotency, 'record').mockRejectedValueOnce(
			new Error('response record unavailable'),
		);

		await expectError(await setup.request('POST', route(), {}, headers), 500, 'INTERNAL_ERROR');
		expect(openChangeRequest).toHaveBeenCalledOnce();

		const getPublisher = vi.fn<SourceControlRegistry['getPublisher']>();
		const withoutPublisher = createTestApi({
			bucket: setup.bucket,
			compute: setup.deps.compute,
			deps: { sourceControl: { ...stubSourceControl(), getPublisher } },
		});

		const replay = await expectOk(
			await withoutPublisher.request('POST', route(), {}, headers),
			'notebooks.change-requests.open',
			201,
		);

		expect(replay.change_request).toMatchObject({
			provider: 'github',
			number: 17,
			url: 'https://github.com/owner/repo/pull/17',
		});
		expect(getPublisher).not.toHaveBeenCalled();
		expect(openChangeRequest).toHaveBeenCalledOnce();
		const outcomes = log.mock.calls
			.map(([line]) => JSON.parse(line as string) as { event?: string })
			.filter(({ event }) => event?.startsWith('change_request.'));
		expect(outcomes.map(({ event }) => event)).toEqual([
			'change_request.captured',
			'change_request.published',
			'change_request.reused',
		]);
	});

	it('replays a recorded response after its source version is pruned', async () => {
		const headers = { 'Idempotency-Key': 'version-pruned-after-publish' };
		const first = await expectOk(
			await setup.request('POST', route(), {}, headers),
			'notebooks.change-requests.open',
			201,
		);
		await setup.deps.services.sessions.markFailed(projectId, sessionId, {
			code: 'TEST_COMPLETE',
			message: 'The original edit session ended',
		});
		for (let index = 0; index <= MAX_VERSIONS; index++) {
			await setup.deps.services.notebooks.synced.sync(projectId, notebookId, {
				repo: 'owner/repo',
				branch: 'main',
				root_path: 'apps',
				commit: `later-${index}`,
				files: [{ path: 'dashboard.py', bytes: encode(`print(${index})`) }],
			});
		}

		const replay = await expectOk(
			await setup.request('POST', route(), {}, headers),
			'notebooks.change-requests.open',
			201,
		);
		expect(replay).toEqual(first);
		expect(openChangeRequest).toHaveBeenCalledOnce();
		await expectError(
			await setup.request(
				'POST',
				route(),
				{},
				{ 'Idempotency-Key': 'version-pruned-new-operation' },
			),
			404,
			'NOT_FOUND',
		);
	});

	it('resumes the same proposal after a publication failure', async () => {
		const log = vi.spyOn(console, 'log').mockImplementation(() => {});
		openChangeRequest.mockRejectedValueOnce(
			markSourceControlPublishFailure(
				new UnavailableError('GitHub request failed with status 403'),
				{ provider: 'github', stage: 'installation', status: 403 },
			),
		);
		const path = `/projects/${projectId}/notebooks/${notebookId}/sessions/${sessionId}/change-requests`;
		const headers = { 'Idempotency-Key': 'retry-dashboard-pr' };

		const failure = await expectError(
			await setup.request('POST', path, {}, headers),
			503,
			'SERVICE_UNAVAILABLE',
		);
		await expectOk(await setup.request('POST', path, {}, headers), 201);

		expect(failure.message).toBe('GitHub request failed with status 403');
		const events = log.mock.calls.map(
			([line]) => JSON.parse(line as string) as Record<string, unknown>,
		);
		expect(events).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					level: 'info',
					event: 'change_request.captured',
					project_id: projectId,
					notebook_id: notebookId,
					size_bytes: expect.any(Number),
				}),
				expect.objectContaining({
					level: 'warn',
					event: 'change_request.publish_failed',
					provider: 'github',
					stage: 'installation',
					condition: null,
					status: 403,
				}),
				expect.objectContaining({
					level: 'info',
					event: 'change_request.published',
					provider: 'github',
					pr_number: 17,
				}),
			]),
		);
		expect(
			events.find((event) => event.event === 'change_request.publish_failed'),
		).not.toHaveProperty('message');
		expect(openChangeRequest).toHaveBeenCalledTimes(2);
		expect(openChangeRequest.mock.calls[0]?.[0].headBranch).toBe(
			openChangeRequest.mock.calls[1]?.[0].headBranch,
		);
	});

	it('does not report a second capture when another capture wins a lookup race', async () => {
		openChangeRequest.mockRejectedValueOnce(new UnavailableError('GitHub is unavailable'));
		const headers = { 'Idempotency-Key': 'capture-lookup-race' };
		await expectError(
			await setup.request('POST', route(), {}, headers),
			503,
			'SERVICE_UNAVAILABLE',
		);

		const log = vi.spyOn(console, 'log').mockImplementation(() => {});
		vi.spyOn(setup.deps.services.proposals, 'getReusableProposal').mockRejectedValueOnce(
			new NotFoundError('Proposal lookup missed a concurrent capture'),
		);
		const capture = vi.spyOn(setup.deps.services.proposals, 'captureProposalWithOutcome');

		await expectOk(await setup.request('POST', route(), {}, headers), 201);

		expect(capture).toHaveBeenCalledOnce();
		const events = log.mock.calls.map(
			([line]) => JSON.parse(line as string) as Record<string, unknown>,
		);
		const eventNames = events.map(({ event }) => event);
		expect(eventNames).not.toContain('change_request.captured');
		expect(eventNames).toContain('change_request.published');
	});

	it('reports reuse when another request publishes after the reusable lookup misses', async () => {
		const log = vi.spyOn(console, 'log').mockImplementation(() => {});
		const headers = { 'Idempotency-Key': 'published-lookup-race' };
		vi.spyOn(setup.deps.services.idempotency, 'record').mockRejectedValueOnce(
			new Error('response record unavailable'),
		);

		await expectError(await setup.request('POST', route(), {}, headers), 500, 'INTERNAL_ERROR');
		expect(openChangeRequest).toHaveBeenCalledOnce();
		log.mockClear();

		vi.spyOn(setup.deps.services.proposals, 'getReusableProposal').mockRejectedValueOnce(
			new NotFoundError('Proposal lookup missed a concurrent publication'),
		);
		const capture = vi.spyOn(setup.deps.services.proposals, 'captureProposalWithOutcome');

		await expectOk(await setup.request('POST', route(), {}, headers), 201);

		expect(capture).toHaveBeenCalledOnce();
		expect(openChangeRequest).toHaveBeenCalledOnce();
		const outcomes = log.mock.calls
			.map(([line]) => JSON.parse(line as string) as { event?: string })
			.filter(({ event }) => event?.startsWith('change_request.'));
		expect(outcomes.map(({ event }) => event)).toEqual(['change_request.reused']);
	});

	it('requires a configured publisher when resuming a pending proposal', async () => {
		openChangeRequest.mockRejectedValueOnce(new UnavailableError('GitHub is unavailable'));
		const headers = { 'Idempotency-Key': 'pending-without-publisher' };
		await expectError(
			await setup.request('POST', route(), {}, headers),
			503,
			'SERVICE_UNAVAILABLE',
		);

		const getPublisher = vi.fn<SourceControlRegistry['getPublisher']>();
		const withoutPublisher = createTestApi({
			bucket: setup.bucket,
			compute: setup.deps.compute,
			deps: { sourceControl: { ...stubSourceControl(), getPublisher } },
		});
		const capture = vi.spyOn(
			withoutPublisher.deps.services.proposals,
			'captureProposalWithOutcome',
		);

		await expectError(
			await withoutPublisher.request('POST', route(), {}, headers),
			503,
			'SERVICE_UNAVAILABLE',
		);

		expect(getPublisher).toHaveBeenCalledExactlyOnceWith('github', projectId);
		expect(capture).not.toHaveBeenCalled();
		expect(openChangeRequest).toHaveBeenCalledOnce();
	});

	it('finishes an incomplete proposal capture before retrying publication', async () => {
		openChangeRequest.mockRejectedValueOnce(new UnavailableError('GitHub is unavailable'));
		const capture = vi.spyOn(setup.deps.services.proposals, 'captureProposalWithOutcome');
		const headers = { 'Idempotency-Key': 'retry-incomplete-capture' };

		await expectError(
			await setup.request('POST', route(), {}, headers),
			503,
			'SERVICE_UNAVAILABLE',
		);
		const firstCapture = capture.mock.results[0];
		if (firstCapture?.type !== 'return') throw new Error('Expected proposal capture');
		const { proposal } = await firstCapture.value;
		const changePath = paths
			.project(projectId)
			.notebook(notebookId)
			.proposal(proposal.proposal_id)
			.change(0);
		await setup.bucket.delete(changePath);

		await expectOk(await setup.request('POST', route(), {}, headers), 201);
		expect(capture).toHaveBeenCalledTimes(2);
		expect(await setup.bucket.head(changePath)).not.toBeNull();
		expect(openChangeRequest).toHaveBeenCalledTimes(2);
	});

	it('resumes a captured proposal after its session and source version are removed', async () => {
		openChangeRequest.mockRejectedValueOnce(new UnavailableError('GitHub is unavailable'));
		const capture = vi.spyOn(setup.deps.services.proposals, 'captureProposalWithOutcome');
		const headers = { 'Idempotency-Key': 'retry-after-session-removal' };

		await expectError(
			await setup.request('POST', route(), {}, headers),
			503,
			'SERVICE_UNAVAILABLE',
		);
		await setup.deps.services.sessions.markFailed(projectId, sessionId, {
			code: 'TEST_COMPLETE',
			message: 'The original edit session ended',
		});
		await setup.bucket.delete(paths.session(projectId, sessionId));
		for (let index = 0; index <= MAX_VERSIONS; index++) {
			await setup.deps.services.notebooks.synced.sync(projectId, notebookId, {
				repo: 'owner/repo',
				branch: 'main',
				root_path: 'apps',
				commit: `pending-retry-${index}`,
				files: [{ path: 'dashboard.py', bytes: encode(`print(${index})`) }],
			});
		}
		expect(
			await setup.bucket.get(
				paths.project(projectId).notebook(notebookId).version(sourceVersionId).meta,
			),
		).toBeNull();

		await expectOk(await setup.request('POST', route(), {}, headers), 201);
		expect(capture).toHaveBeenCalledOnce();
		expect(openChangeRequest).toHaveBeenCalledTimes(2);
		expect(openChangeRequest.mock.calls[1]?.[0]).toMatchObject({ baseCommit: 'abc123' });
	});

	it('does not infer provenance for a stale session created before provenance tracking', async () => {
		const versionPath = paths.project(projectId).notebook(notebookId).version(sourceVersionId).meta;
		const object = await setup.bucket.get(versionPath);
		if (!object) throw new Error('Expected the source version');
		const { git_source: _gitSource, ...legacyVersion } = await object
			.json()
			.then(z.record(z.string(), z.unknown()).parse);
		await setup.bucket.put(versionPath, JSON.stringify(legacyVersion));
		await setup.deps.services.notebooks.synced.sync(projectId, notebookId, {
			repo: 'owner/repo',
			branch: 'main',
			root_path: 'apps',
			commit: 'newer-commit',
			files: [{ path: 'dashboard.py', bytes: encode('print("newer")') }],
		});

		const error = await expectError(
			await setup.request(
				'POST',
				route(),
				{},
				{ 'Idempotency-Key': 'stale-pre-provenance-session' },
			),
			409,
			'CONFLICT',
		);
		expect(error.message).toContain('restart from the latest synced version');
		expect(openChangeRequest).not.toHaveBeenCalled();
	});

	it('requires project manager access', async () => {
		const outsider = createTestApi({
			bucket: setup.bucket,
			userId: uid('outsider'),
			compute: setup.deps.compute,
			deps: { sourceControl: setup.deps.sourceControl },
		});
		await expectError(
			await outsider.request(
				'POST',
				`/projects/${projectId}/notebooks/${notebookId}/sessions/${sessionId}/change-requests`,
				{},
				{ 'Idempotency-Key': 'forbidden-pr' },
			),
			403,
			'FORBIDDEN',
		);
		expect(openChangeRequest).not.toHaveBeenCalled();
	});

	it('fails before capture when the provider is not configured', async () => {
		const withoutPublisher = createTestApi({
			bucket: setup.bucket,
			compute: setup.deps.compute,
		});
		const capture = vi.spyOn(
			withoutPublisher.deps.services.proposals,
			'captureProposalWithOutcome',
		);
		await expectError(
			await withoutPublisher.request(
				'POST',
				`/projects/${projectId}/notebooks/${notebookId}/sessions/${sessionId}/change-requests`,
				{},
				{ 'Idempotency-Key': 'unconfigured-pr' },
			),
			503,
			'SERVICE_UNAVAILABLE',
		);
		expect(capture).not.toHaveBeenCalled();
		expect(openChangeRequest).not.toHaveBeenCalled();
	});

	it('requires an idempotency key for the external side effect', async () => {
		await expectError(
			await setup.request(
				'POST',
				`/projects/${projectId}/notebooks/${notebookId}/sessions/${sessionId}/change-requests`,
				{},
			),
			422,
			'VALIDATION_ERROR',
		);
		expect(openChangeRequest).not.toHaveBeenCalled();
	});

	it.each([
		['a whitespace-only title', { title: '   ' }],
		['a title over 256 characters', { title: 'x'.repeat(257) }],
		['a body over 64 KiB', { body: 'x'.repeat(65_537) }],
		['a malformed target proposal id', { target_proposal_id: '../proposal' }],
	])('rejects %s before capture or provider access', async (_label, body) => {
		await expectError(
			await setup.request('POST', route(), body, { 'Idempotency-Key': 'invalid-body' }),
			422,
			'VALIDATION_ERROR',
		);
		expect(openChangeRequest).not.toHaveBeenCalled();
	});

	it('rejects an oversized idempotency key before provider access', async () => {
		await expectError(
			await setup.request('POST', route(), {}, { 'Idempotency-Key': 'x'.repeat(256) }),
			422,
			'VALIDATION_ERROR',
		);
		expect(openChangeRequest).not.toHaveBeenCalled();
	});

	it('rejects a local notebook before inspecting the git session', async () => {
		const local = await setup.deps.services.notebooks.createNotebook(
			projectId,
			{ title: 'Local', description: 'd', code: 'print(1)' },
			ACTOR,
		);
		await expectError(
			await setup.request(
				'POST',
				`/projects/${projectId}/notebooks/${local.id}/sessions/${sessionId}/change-requests`,
				{},
				{ 'Idempotency-Key': 'local-notebook' },
			),
			409,
			'CONFLICT',
		);
		expect(openChangeRequest).not.toHaveBeenCalled();
	});

	it('rejects a session that is no longer running', async () => {
		await setup.deps.services.sessions.markFailed(projectId, sessionId, {
			code: 'TEST_FAILURE',
			message: 'stopped',
		});
		await expectError(
			await setup.request('POST', route(), {}, { 'Idempotency-Key': 'stopped-session' }),
			409,
			'CONFLICT',
		);
		expect(openChangeRequest).not.toHaveBeenCalled();
	});

	it('rejects a session without a synced source revision', async () => {
		const session = await setup.deps.services.sessions.createSession({
			project_id: projectId,
			notebook_id: notebookId,
			user_id: ACTOR,
			sandbox_id: createSandboxId(),
		});
		sessionId = session.session_id;
		await setup.deps.services.sessions.setRunning(projectId, sessionId, 'https://sandbox.example');

		const error = await expectError(
			await setup.request('POST', route(), {}, { 'Idempotency-Key': 'missing-source-revision' }),
			409,
			'CONFLICT',
		);
		expect(error.message).toContain('no synced source revision');
		expect(openChangeRequest).not.toHaveBeenCalled();
	});

	it('rejects unchanged notebook content without calling the provider', async () => {
		const { instance } = makeFsSandbox({ files: { 'dashboard.py': 'print("before")' } });
		const unchanged = createTestApi({
			bucket: setup.bucket,
			compute: fakeComputeFrom(instance),
			deps: { sourceControl: setup.deps.sourceControl },
		});
		await expectError(
			await unchanged.request('POST', route(), {}, { 'Idempotency-Key': 'unchanged-notebook' }),
			409,
			'CONFLICT',
		);
		expect(openChangeRequest).not.toHaveBeenCalled();
	});

	it('uses distinct deterministic proposal branches for distinct idempotency keys', async () => {
		await expectOk(
			await setup.request('POST', route(), {}, { 'Idempotency-Key': 'first-change' }),
			201,
		);
		await expectOk(
			await setup.request('POST', route(), {}, { 'Idempotency-Key': 'second-change' }),
			201,
		);
		expect(openChangeRequest).toHaveBeenCalledTimes(2);
		expect(openChangeRequest.mock.calls[0]?.[0].headBranch).not.toBe(
			openChangeRequest.mock.calls[1]?.[0].headBranch,
		);
	});

	it('rejects changed text or update targets under the same idempotency key', async () => {
		const headers = { 'Idempotency-Key': 'same-operation' };
		await expectOk(await setup.request('POST', route(), { title: 'First title' }, headers), 201);
		await expectError(
			await setup.request(
				'POST',
				route(),
				{ title: 'Different title', target_proposal_id: createProposalId() },
				headers,
			),
			422,
			'VALIDATION_ERROR',
		);
		expect(openChangeRequest).toHaveBeenCalledOnce();
		expect(openChangeRequest.mock.calls[0]?.[0].title).toBe('First title');
	});

	it('returns a service error and keeps the proposal retryable for malformed provider output', async () => {
		openChangeRequest.mockImplementationOnce(async (providerInput) => ({
			number: 0,
			url: 'http://github.com/owner/repo/pull/0',
			headBranch: providerInput.headBranch,
			headCommit: '',
		}));
		const headers = { 'Idempotency-Key': 'malformed-provider' };
		await expectError(
			await setup.request('POST', route(), {}, headers),
			503,
			'SERVICE_UNAVAILABLE',
		);
		await expectOk(await setup.request('POST', route(), {}, headers), 201);
		expect(openChangeRequest).toHaveBeenCalledTimes(2);
	});
});
