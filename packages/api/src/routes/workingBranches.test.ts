import { z } from 'zod';
import { assert, describe, expect, it, vi } from 'vitest';
import { NotebookId } from '@marimo-hub/core/ids';
import { publishRequestReceipt } from '../testing/publishRequestReceipt';

import { unzipSync } from 'fflate';
import { createPreviewId, UserId, UnavailableError } from '@marimo-hub/core';
import { ACTOR, localResourceSecurity, makeSubjectContext } from '@marimo-hub/core/testing';
import { createTestApi, expectError, expectOk } from '../testing';
import { workingBranchFixture } from '../testing/workingBranches';
import { toSessionResponse } from './sessions';

async function setup() {
	const env = await workingBranchFixture();
	const path = `/projects/${env.project.id}/notebooks`;
	const created = await expectOk(
		await env.request('POST', `${path}/git`, env.createBody, { 'Idempotency-Key': 'create' }),
		'notebooks.create-git',
		201,
	);
	const nid = NotebookId.parse(created.notebook.id);
	const sid = await env.session(nid);
	return { ...env, nid, sid, path: `${path}/${nid}` };
}

describe('working branch routes', { timeout: 30000 }, () => {
	it('saves only reviewed branch changes and reuses the PR on retry', async () => {
		const env = await workingBranchFixture();
		const api = createTestApi({
			bucket: env.bucket,
			compute: env.deps.compute,
			deps: {
				sandbox: env.deps.sandbox,
				githubPublishActor: 'user',
				sourceControl: {
					...env.sourceControl,
					publicationActor: async (_provider, userId) => ({
						kind: 'user',
						verification: 'required',
						userId,
						accountId: '1',
						generation: '1',
						connectionId: '1',
					}),
				},
			},
		});
		const base = `/projects/${env.project.id}/notebooks`;
		const { notebook } = await expectOk(
			await env.request('POST', `${base}/git`, env.createBody, { 'Idempotency-Key': 'create' }),
			'notebooks.create-git',
			201,
		);
		const key = 'mhub_review_test';
		const sid = await env.session(NotebookId.parse(notebook.id), key);
		const sessionPath = `${base}/${notebook.id}/sessions/${sid}`;
		env.edit('review me');
		const submit = () =>
			api.app.request(`/api/publish-requests/v1/projects/${env.project.id}/sessions/${sid}`, {
				method: 'POST',
				headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
				body: JSON.stringify({ title: 'PR', body: 'changes' }),
			});
		const { id } = await expectOk(await submit(), publishRequestReceipt.parse, 201);
		const review = await expectOk(
			await api.request('GET', `${sessionPath}/publish-requests/${id}`),
			'notebooks.publish-requests.get',
		);
		assert(review.state !== 'published');
		expect(review.files).toMatchObject([{ before: 'base', after: 'review me' }]);
		env.edit('later edits');
		await expectError(await api.request('GET', `${sessionPath}/publish-requests/${id}`), 409);
		const confirm = (requestId: string, reviewer = api) =>
			reviewer.request('POST', `${sessionPath}/publish-requests/${requestId}/confirm`, {
				title: 'Reviewed PR',
				body: 'Reviewed description',
			});
		await expectError(await confirm(id), 409);
		await expectError(await confirm(id), 409);
		expect(env.writer.prepareCommit).not.toHaveBeenCalled();
		expect(env.writer.advanceBranch).not.toHaveBeenCalled();
		const branchPath = `${base}/${notebook.id}/working-branch`;
		const { last_save } = await expectOk(
			await api.request('GET', branchPath),
			'notebooks.working-branch.get',
		);
		assert(last_save);
		expect(last_save.state).toBe('conflict');
		const recovery = await api.request('GET', `${branchPath}/saves/${last_save.id}/recovery`);
		expect(recovery.status).toBe(200);
		const files = unzipSync(new Uint8Array(await recovery.arrayBuffer()));
		expect(new TextDecoder().decode(files['files/app.py'])).toBe('later edits');
		const { id: nextId } = await expectOk(await submit(), publishRequestReceipt.parse, 201);
		vi.mocked(env.reader.fetchWorkspace)
			.mockRejectedValueOnce(new UnavailableError('Failed to import the remote commit'))
			.mockRejectedValueOnce(new UnavailableError('Import failed again during takeover'));
		await expectError(await confirm(nextId), 503);
		expect(env.writer.openBranchChangeRequest).not.toHaveBeenCalled();
		expect(
			await expectOk(await api.request('GET', `${sessionPath}/publish-requests/${nextId}`)),
		).toMatchObject({
			state: 'confirmed',
			title: 'Reviewed PR',
			body: 'Reviewed description',
		});
		vi.mocked(env.writer.openBranchChangeRequest).mockImplementationOnce(async () => {
			await expectError(await submit(), 409);
			throw new UnavailableError('Provider unavailable');
		});
		const manager = UserId.parse('second-manager');
		await api.deps.services.projects.addMember(
			env.project.id,
			{ user_id: manager },
			'manager',
			ACTOR,
		);
		const second = createTestApi({
			bucket: env.bucket,
			compute: env.deps.compute,
			userId: manager,
			deps: {
				sandbox: env.deps.sandbox,
				githubPublishActor: 'user',
				sourceControl: api.deps.sourceControl,
			},
		});
		const resume = vi.spyOn(second.deps.services.workingBranches, 'resume');
		const newSave = vi.spyOn(second.deps.services.workingBranches, 'save');
		await expectError(await confirm(nextId, second), 503);
		expect(env.writer.openBranchChangeRequest).not.toHaveBeenCalled();
		await expectError(await confirm(nextId, second), 503);
		env.edit('unrelated edits after the save');
		expect(
			await expectOk(await second.request('GET', `${sessionPath}/publish-requests/${nextId}`)),
		).toMatchObject({ files: [{ before: 'base', after: 'later edits' }] });
		const published = await expectOk(await confirm(nextId), 'notebooks.publish-requests.confirm');
		expect(published.pull_request_url).toBe('https://github.com/owner/repo/pull/42');
		expect(await expectOk(await confirm(nextId))).toEqual(published);
		expect(resume).toHaveBeenCalledTimes(2);
		expect(resume.mock.calls[1][2]).toBe(resume.mock.calls[0][2]);
		expect(newSave).not.toHaveBeenCalled();
		expect(env.writer.advanceBranch).toHaveBeenCalledOnce();
		expect(env.writer.openBranchChangeRequest).toHaveBeenCalledTimes(2);
		expect(env.writer.openBranchChangeRequest).toHaveBeenCalledWith(
			expect.objectContaining({ title: 'Reviewed PR', body: 'Reviewed description' }),
		);
	});

	it('requires the feature and key, and permits editors to create a branch', async () => {
		const env = await workingBranchFixture();
		const path = `/projects/${env.project.id}/notebooks/git`;
		await expectError(await env.request('POST', path, env.createBody), 400);
		const editor = UserId.parse('editor');
		await env.deps.services.projects.addMember(
			env.project.id,
			{ user_id: editor },
			'editor',
			ACTOR,
		);
		const api = createTestApi({
			bucket: env.bucket,
			userId: editor,
			deps: { sourceControl: env.sourceControl },
		});
		const created = await expectOk(
			await api.request('POST', path, env.createBody, { 'Idempotency-Key': 'one' }),
			'notebooks.create-git',
			201,
		);
		expect(
			(
				await expectOk(
					await api.request('POST', path, env.createBody, { 'Idempotency-Key': 'one' }),
					'notebooks.create-git',
					201,
				)
			).notebook.id,
		).toBe(created.notebook.id);
		expect(env.writer.createBranch).toHaveBeenCalledOnce();
		await expectError(
			await api.request('POST', path, { ...env.createBody, fork: undefined, branch: 'main' }),
			403,
		);
		const disabled = createTestApi({ bucket: env.bucket });
		await expectError(
			await disabled.request('POST', path, env.createBody, { 'Idempotency-Key': 'disabled' }),
			503,
		);
	});
	it.each(['main', 'other'])(
		'rejects fork with explicit branch %s before provider writes',
		async (branch) => {
			const env = await workingBranchFixture();
			await expectError(
				await env.request(
					'POST',
					`/projects/${env.project.id}/notebooks/git`,
					{
						...env.createBody,
						branch,
					},
					{ 'Idempotency-Key': 'ambiguous' },
				),
				400,
				'BAD_REQUEST',
			);
			expect(env.writer.createBranch).not.toHaveBeenCalled();
		},
	);
	it('hides creation replay after notebook security labels change', async () => {
		const env = await workingBranchFixture();
		const api = createTestApi({
			bucket: env.bucket,
			deps: {
				sourceControl: env.sourceControl,
				resourceSecurity: localResourceSecurity(
					['UNCLASSIFIED', 'SECRET'],
					makeSubjectContext({ classification: 'UNCLASSIFIED', compartments: [] }),
				),
			},
		});
		const path = `/projects/${env.project.id}/notebooks`;
		const create = () =>
			api.request('POST', `${path}/git`, env.createBody, { 'Idempotency-Key': 'create' });
		const created = await expectOk(await create(), 'notebooks.create-git', 201);
		const nid = NotebookId.parse(created.notebook.id);
		await env.deps.services.notebooks.setSecurityLabels(
			env.project.id,
			nid,
			{ classification: 'SECRET', compartments: ['finance'] },
			ACTOR,
		);
		await expectError(await api.request('GET', `${path}/${nid}`), 404);
		await expectError(await create(), 404);
		expect(env.writer.createBranch).toHaveBeenCalledOnce();
	});
	it('revalidates editor access after provider reads and before creating a branch', async () => {
		const env = await workingBranchFixture();
		const editor = UserId.parse('editor');
		await env.deps.services.projects.addMember(
			env.project.id,
			{ user_id: editor },
			'editor',
			ACTOR,
		);
		const original = env.reader.fetchWorkspace;
		vi.mocked(env.reader.fetchWorkspace).mockImplementationOnce(async (...args) => {
			await env.deps.services.projects.removeMember(env.project.id, editor, ACTOR);
			return original(...args);
		});
		const api = createTestApi({
			bucket: env.bucket,
			userId: editor,
			deps: { sourceControl: env.sourceControl },
		});
		const response = await api.request(
			'POST',
			`/projects/${env.project.id}/notebooks/git`,
			env.createBody,
			{ 'Idempotency-Key': 'revoked' },
		);
		await expectError(response, 403, 'FORBIDDEN');
		expect(env.writer.createBranch).not.toHaveBeenCalled();
	});
	it('revalidates editor access before opening a PR', async () => {
		const env = await setup();
		const editor = UserId.parse('editor');
		await env.deps.services.projects.addMember(
			env.project.id,
			{ user_id: editor },
			'editor',
			ACTOR,
		);
		const original = env.writer.inspectBranch;
		vi.mocked(env.writer.inspectBranch).mockImplementationOnce(async (...args) => {
			await env.deps.services.projects.removeMember(env.project.id, editor, ACTOR);
			return original(...args);
		});
		const api = createTestApi({
			bucket: env.bucket,
			userId: editor,
			deps: { sourceControl: env.sourceControl },
		});
		const response = await api.request(
			'POST',
			`${env.path}/working-branch/change-request`,
			{},
			{ 'Idempotency-Key': 'pr' },
		);
		await expectError(response, 403, 'FORBIDDEN');
		expect(env.writer.openBranchChangeRequest).not.toHaveBeenCalled();
	});
	it('saves, exposes safe receipts, downloads capture and opens a draft PR', async () => {
		const env = await setup();
		const launched = await env.deps.services.sessions.getSession(env.project.id, env.sid);
		env.edit('changed');
		const receipt = await expectOk(
			await env.request(
				'POST',
				`${env.path}/sessions/${env.sid}/working-branch/saves`,
				{ message: 'Update app' },
				{ 'Idempotency-Key': 'save' },
			),
			'notebooks.working-branch.saves.create',
		);
		expect(receipt.state).toBe('complete');
		for (const [method, suffix] of [
			['GET', ''],
			['POST', '/heartbeat'],
		]) {
			const session = await expectOk(
				await env.request(method, `${env.path}/sessions/${env.sid}${suffix}`),
				suffix ? 'sessions.heartbeat' : 'sessions.get',
			);
			expect(session.source_version_id).toBe(launched.source_version_id);
			expect(session.working_branch_version_id).toBe(receipt.version_id);
			expect(session.working_branch_version_id).not.toBe(session.source_version_id);
		}

		const savedSession = await env.deps.services.sessions.getSession(env.project.id, env.sid);
		const grants = {
			role: 'editor' as const,
			attach: true,
			stop: true,
			surface: true,
			appReadOnly: false,
		};
		const appOnly = toSessionResponse(savedSession, { ...grants, appReadOnly: true });
		const preview = toSessionResponse(
			{
				...savedSession,
				origin: {
					type: 'preview',
					notebook_id: env.nid,
					preview_id: createPreviewId(),
					revision_id: savedSession.working_branch_version_id!,
					commit: 'a'.repeat(40),
				},
			},
			grants,
		);
		for (const hidden of [appOnly, preview]) {
			expect(hidden.source_version_id).toBeUndefined();
			expect(hidden.working_branch_version_id).toBeUndefined();
		}
		expect(receipt).not.toHaveProperty('fingerprint');
		expect(receipt).not.toHaveProperty('co_author');
		expect(
			(
				await expectOk(
					await env.request('GET', `${env.path}/working-branch`),
					'notebooks.working-branch.get',
				)
			).last_save?.id,
		).toBe(receipt.id);
		expect(
			(
				await expectOk(
					await env.request('GET', `${env.path}/working-branch/saves/${receipt.id}`),
					'notebooks.working-branch.saves.get',
				)
			).commit,
		).toBe(receipt.commit);
		const archive = await env.request(
			'GET',
			`${env.path}/working-branch/saves/${receipt.id}/recovery`,
		);
		expect(archive.headers.get('content-type')).toBe('application/zip');
		expect(
			new TextDecoder().decode(
				unzipSync(new Uint8Array(await archive.arrayBuffer()))['files/app.py'],
			),
		).toBe('changed');
		const openPr = () =>
			env.request(
				'POST',
				`${env.path}/working-branch/change-request`,
				{},
				{ 'Idempotency-Key': 'pr' },
			);
		await expectError(
			await env.request('POST', `${env.path}/working-branch/change-request`, {}),
			422,
		);
		const pr = await expectOk(await openPr(), 'notebooks.working-branch.change-request.open', 201);
		expect(await expectOk(await openPr(), 201)).toEqual(pr);
		expect(pr).toMatchObject({
			number: 42,
			base_branch: 'main',
			head_branch: expect.stringContaining('marimohub/'),
		});
		expect(pr).not.toHaveProperty('headBranch');
		expect(pr).not.toHaveProperty('baseBranch');
		const status = await expectOk(
			await env.request('GET', `${env.path}/working-branch`),
			'notebooks.working-branch.get',
		);
		expect(status.change_request).toEqual(pr);
		expect(env.writer.openBranchChangeRequest).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({ draft: true, baseBranch: 'main' }),
		);
	});
	it('limits save receipts and recovery captures to the author and managers', async () => {
		const env = await setup();
		env.edit('private');
		const receipt = await expectOk(
			await env.request(
				'POST',
				`${env.path}/sessions/${env.sid}/working-branch/saves`,
				{},
				{ 'Idempotency-Key': 'save' },
			),
			'notebooks.working-branch.saves.create',
		);
		const as = async (id: string, role: 'editor' | 'manager') => {
			const user = UserId.parse(id);
			await env.deps.services.projects.addMember(env.project.id, { user_id: user }, role, ACTOR);
			return createTestApi({
				bucket: env.bucket,
				userId: user,
				deps: { sourceControl: env.sourceControl },
			});
		};
		const savePath = `${env.path}/working-branch/saves/${receipt.id}`;
		const editor = await as('editor', 'editor');
		await expectError(await editor.request('GET', savePath), 403, 'FORBIDDEN');
		await expectError(await editor.request('GET', `${savePath}/recovery`), 403, 'FORBIDDEN');
		const manager = await as('manager', 'manager');
		expect(
			(await expectOk(await manager.request('GET', savePath), 'notebooks.working-branch.saves.get'))
				.id,
		).toBe(receipt.id);
		const archive = await manager.request('GET', `${savePath}/recovery`);
		expect(archive.status).toBe(200);
		expect(archive.headers.get('content-type')).toBe('application/zip');
	});
	it('lets another editor finish a remotely committed save but not an unconfirmed one', async () => {
		const env = await setup();
		const editor = UserId.parse('editor');
		await env.deps.services.projects.addMember(
			env.project.id,
			{ user_id: editor },
			'editor',
			ACTOR,
		);
		const api = createTestApi({
			bucket: env.bucket,
			userId: editor,
			deps: { sourceControl: env.sourceControl },
		});
		env.edit('first');
		vi.mocked(env.writer.advanceBranch).mockImplementationOnce(async ({ commit }) => {
			env.setHead(commit);
			throw new Error('lost response');
		});
		const dispatched = await expectOk(
			await env.request(
				'POST',
				`${env.path}/sessions/${env.sid}/working-branch/saves`,
				{},
				{ 'Idempotency-Key': 'dispatched' },
			),
			'notebooks.working-branch.saves.create',
		);
		expect(dispatched.state).toBe('ref_dispatched');
		await expectError(
			await api.request('POST', `${env.path}/working-branch/saves/${dispatched.id}/retry`),
			409,
		);
		vi.mocked(env.reader.fetchWorkspace).mockRejectedValueOnce(new Error('unavailable'));
		const committed = await expectOk(
			await env.request('POST', `${env.path}/working-branch/saves/${dispatched.id}/retry`),
			'notebooks.working-branch.saves.retry',
		);
		expect(committed.state).toBe('remote_committed');
		const done = await expectOk(
			await api.request('POST', `${env.path}/working-branch/saves/${committed.id}/retry`),
			'notebooks.working-branch.saves.retry',
		);
		expect(done.state).toBe('complete');
	});
	it('resumes a lost update by receipt ID without recapturing later edits', async () => {
		const env = await setup();
		env.edit('captured');
		vi.mocked(env.writer.advanceBranch).mockImplementationOnce(async ({ commit }) => {
			env.setHead(commit);
			throw new Error('lost response');
		});
		const pending = await expectOk(
			await env.request(
				'POST',
				`${env.path}/sessions/${env.sid}/working-branch/saves`,
				{},
				{ 'Idempotency-Key': 'save' },
			),
			'notebooks.working-branch.saves.create',
		);
		expect(pending.state).toBe('ref_dispatched');
		env.edit('later');
		const done = await expectOk(
			await env.request('POST', `${env.path}/working-branch/saves/${pending.id}/retry`),
			'notebooks.working-branch.saves.retry',
		);
		expect(done.state).toBe('complete');
		expect(env.writer.prepareCommit).toHaveBeenCalledOnce();
		expect(env.writer.advanceBranch).toHaveBeenCalledOnce();
		expect(
			new TextDecoder().decode(env.snapshots.get(z.string().parse(done.commit))!.get('app.py')),
		).toBe('captured');
	});
	it('requires the new token grant and rejects the legacy proposal path', async () => {
		const env = await setup();
		const token = (actions: ('working-branch.write' | 'notebook.write')[]) =>
			createTestApi({
				bucket: env.bucket,
				subject: {
					credential: {
						kind: 'personal-access-token',
						grant: { actions, projects: [env.project.id] },
					},
				},
				deps: { sourceControl: env.sourceControl },
			});
		await expectError(
			await token(['notebook.write']).request('GET', `${env.path}/working-branch`),
			403,
		);
		await expectOk(
			await token(['working-branch.write']).request('GET', `${env.path}/working-branch`),
		);
		await expectError(
			await env.request(
				'POST',
				`${env.path}/sessions/${env.sid}/change-requests`,
				{},
				{ 'Idempotency-Key': 'old' },
			),
			409,
		);
		expect(env.writer.prepareCommit).not.toHaveBeenCalled();
	});
	it('denies viewers and mismatched sessions before provider writes', async () => {
		const env = await setup();
		env.edit('private');
		const viewer = UserId.parse('viewer');
		await env.deps.services.projects.addMember(
			env.project.id,
			{ user_id: viewer },
			'viewer',
			ACTOR,
		);
		const api = createTestApi({
			bucket: env.bucket,
			userId: viewer,
			deps: { sourceControl: env.sourceControl },
		});
		await expectError(
			await api.request(
				'POST',
				`${env.path}/sessions/${env.sid}/working-branch/saves`,
				{},
				{ 'Idempotency-Key': 'save' },
			),
			403,
		);
		await expectError(await api.request('GET', `${env.path}/working-branch`), 403);
		const other = await env.deps.services.notebooks.createNotebook(
			env.project.id,
			{ title: 'Other', description: '', code: '' },
			ACTOR,
		);
		await expectError(
			await env.request(
				'POST',
				`/projects/${env.project.id}/notebooks/${other.id}/sessions/${env.sid}/working-branch/saves`,
				{},
				{ 'Idempotency-Key': 'save' },
			),
			404,
		);
		expect(env.writer.prepareCommit).not.toHaveBeenCalled();
	});
});
