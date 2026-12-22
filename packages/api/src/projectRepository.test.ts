import { expect, it, vi } from 'vitest';
import { ForbiddenError, NotFoundError } from '@marimo-hub/core/errors';
import type { ChatRepository } from '@marimo-hub/core/chat';
import type { RepositoryReader } from '@marimo-hub/core/ports/source-control';
import { ACTOR, uid } from '@marimo-hub/core/testing';
import { createInitializedBucket, makeTestDeps, stubSourceControl } from './testing';
import { makeTestGitHubAccount } from './testing/githubAccount';
import { browseProjectRepository, readProjectRepositoryFile } from './projectRepository';

const repository = 'https://github.com/team/private';
const commit = 'a'.repeat(40);
const pin = {
	repository,
	ref: commit,
	paths: [
		{ type: 'directory', path: 'src' },
		{ type: 'file', path: 'README' },
	],
} satisfies ChatRepository;
const owner = uid('owner');

async function fixture() {
	const bucket = await createInitializedBucket();
	const { accounts } = makeTestGitHubAccount(bucket);
	const state = new URL(await accounts.begin(ACTOR, 'browser')).searchParams.get('state')!;
	await accounts.complete(ACTOR, 'browser', state, 'code');
	const readFile = vi.fn<RepositoryReader['readFile']>(async () => ({
		status: 'ok',
		bytes: Buffer.from('private text'),
	}));
	const browse = vi.fn<RepositoryReader['browse']>(async () => ({
		commit,
		path: '',
		entries: [],
		truncated: false,
		next_page: null,
	}));
	const getUserRepositoryReader = vi.fn(
		async (_provider: string, _pid: string, user: typeof ACTOR) => {
			await accounts.reference(user);
			return { readFile, browse };
		},
	);
	const sourceControl = {
		...stubSourceControl(),
		getUserRepositoryReader,
		getPublisher: vi.fn(),
		getReader: vi.fn(),
	};
	const deps = makeTestDeps(bucket, { sourceControl, githubAccounts: accounts });
	const { id: pid } = await deps.services.projects.createProject(
		{ name: 'Project', description: '' },
		owner,
	);
	await deps.services.projects.addMember(pid, { user_id: ACTOR }, 'viewer', owner);
	const principal = {
		id: ACTOR,
		email: 'actor@example.com',
		credential: { kind: 'development' as const },
	};
	const context = { deps, principal, pid };
	return { context, sourceControl, readFile, browse, accounts };
}

it('resolves a branch through the connected account and reads only by SHA', async () => {
	const { context, sourceControl, readFile, accounts } = await fixture();
	const result = await browseProjectRepository(context, 'team/private', {
		operation: 'directory',
		branch: 'main',
		path: '',
		page: 1,
	});
	expect(result).toEqual({
		repository,
		commit,
		path: '',
		entries: [],
		truncated: false,
		next_page: null,
	});
	for (const path of ['README', 'src/file', 'src/lib/file']) {
		await expect(readProjectRepositoryFile(context, pin, path)).resolves.toEqual({
			status: 'ok',
			text: 'private text',
			truncated: false,
		});
		expect(readFile).toHaveBeenLastCalledWith({ repository, commit, path, signal: undefined });
	}
	expect(sourceControl.getUserRepositoryReader).toHaveBeenCalledWith('github', context.pid, ACTOR);
	await accounts.disconnect(ACTOR);
	await expect(readProjectRepositoryFile(context, pin, 'README')).rejects.toThrow();
	expect(readFile).toHaveBeenCalledTimes(3);
	expect(sourceControl.getReader).not.toHaveBeenCalled();
	expect(sourceControl.getPublisher).not.toHaveBeenCalled();
});

it('rechecks project membership before accessing the repository', async () => {
	const { context, readFile } = await fixture();
	await readProjectRepositoryFile(context, pin, 'README');
	await context.deps.services.projects.removeMember(context.pid, ACTOR, owner);
	await expect(readProjectRepositoryFile(context, pin, 'README')).rejects.toBeInstanceOf(
		NotFoundError,
	);
	expect(readFile).toHaveBeenCalledOnce();
});

it('blocks scope escapes, unsafe coordinates, and mutable refs before provider access', async () => {
	const { context, sourceControl } = await fixture();
	for (const path of ['src2/app', 'src', 'README/foo', 'readme', 'other'])
		await expect(readProjectRepositoryFile(context, pin, path)).rejects.toBeInstanceOf(
			ForbiddenError,
		);
	for (const path of [
		'src/../private',
		'src//app',
		'src/.git/config',
		'src/./file',
		'src/\\app',
		'/src/file',
		'',
	])
		await expect(readProjectRepositoryFile(context, pin, path)).rejects.toThrow(
			'Invalid repository path',
		);
	for (const repo of [
		'https://token@github.com/team/private',
		'https://other.test/team/private',
		'team/private?key=token',
	])
		await expect(
			readProjectRepositoryFile(context, { ...pin, repository: repo }, 'README'),
		).rejects.toThrow('Invalid GitHub repository');
	await expect(
		readProjectRepositoryFile(context, { ...pin, ref: 'main' }, 'README'),
	).rejects.toThrow('full commit');
	expect(sourceControl.getUserRepositoryReader).not.toHaveBeenCalled();
});

it('bounds text at UTF-8 boundaries and rejects invalid or binary content even past the cutoff', async () => {
	const { context, readFile } = await fixture();
	const read = (bytes: Uint8Array) => {
		readFile.mockResolvedValueOnce({ status: 'ok', bytes });
		return readProjectRepositoryFile(context, { ...pin, paths: [] }, 'any/file');
	};
	const prefix = 'a'.repeat(16 * 1024 - 1);
	await expect(read(Buffer.from(`${prefix}🙂`))).resolves.toEqual({
		status: 'ok',
		text: prefix,
		truncated: true,
	});
	await expect(read(Buffer.from(`${prefix}b`))).resolves.toEqual({
		status: 'ok',
		text: `${prefix}b`,
		truncated: false,
	});
	for (const byte of [0, 255])
		await expect(
			read(Buffer.concat([Buffer.from(`${prefix}abc`), Buffer.from([byte])])),
		).resolves.toEqual({ status: 'binary' });
	await expect(read(Buffer.alloc(262145))).resolves.toEqual({ status: 'too_large' });
});

it('discards a file if project membership is revoked while the provider reads it', async () => {
	const { context, readFile } = await fixture();
	readFile.mockImplementationOnce(async () => {
		await context.deps.services.projects.removeMember(context.pid, ACTOR, owner);
		return { status: 'ok', bytes: Buffer.from('private text') };
	});
	await expect(readProjectRepositoryFile(context, pin, 'README')).rejects.toBeInstanceOf(
		NotFoundError,
	);
});

it('discards directory listings returned after account disconnection', async () => {
	const { context, accounts, browse } = await fixture();
	browse.mockImplementationOnce(async () => {
		await accounts.disconnect(ACTOR);
		return { commit, path: '', entries: [], truncated: false, next_page: null };
	});
	await expect(
		browseProjectRepository(context, repository, {
			operation: 'directory',
			commit,
			path: '',
			page: 1,
		}),
	).rejects.toThrow();
});
