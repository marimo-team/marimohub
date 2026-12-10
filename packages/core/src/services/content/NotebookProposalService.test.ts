import { z } from 'zod';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MAX_REQUEST_BYTES } from '../../constants';
import { UnavailableError } from '../../errors';
import { createNotebookId, createProjectId, createProposalId, createVersionId } from '../../ids';
import type { NotebookId, ProjectId, ProposalId, UserId, VersionId } from '../../ids';
import { paths } from '../../paths';
import type { Bucket, BucketPutOptions } from '../../ports/bucket';
import type { Metrics } from '../../ports/metrics';
import { execResult, listFilesFailure, readFileFailure } from '../../ports/sandbox';
import {
	markSourceControlPublishFailure,
	sourceControlPublishFailure,
} from '../../ports/sourceControl';
import type {
	OpenChangeRequestResult,
	SourceControlPublisher,
	SourceControlRegistry,
} from '../../ports/sourceControl';
import type { SandboxInstance } from '../../ports/sandbox';
import type { Session } from '../../schema';
import {
	ACTOR,
	makeFsSandbox,
	makeGitWorkingTreeSandbox,
	makeSession,
	setupTestEnv,
	uid,
} from '../../testing';
import { shellQuote } from '../runtime/shell';
import {
	DEFAULT_PROPOSAL_PAYLOAD_RETENTION_MS,
	DEFAULT_PROPOSAL_PAYLOAD_SWEEP_GRACE_MS,
	NotebookProposalService,
} from './NotebookProposalService';
import { MAX_VERSIONS } from './NotebookService';

const encode = (value: string) => new TextEncoder().encode(value);

function deferred<T>() {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>((resolvePromise) => {
		resolve = resolvePromise;
	});
	return { promise, resolve };
}
const LARGE_CONTENT_TEST_TIMEOUT_MS = 15_000;

function runShellCommand(command: string) {
	const result = spawnSync('/bin/sh', ['-lc', command], {
		encoding: 'utf8',
		maxBuffer: Math.ceil(((MAX_REQUEST_BYTES + 1) * 4) / 3) + 1024,
		timeout: 1_000,
	});
	if (result.error) throw result.error;
	return execResult(result.status === 0, result.stdout ?? '', result.stderr);
}

describe('NotebookProposalService', () => {
	let env: Awaited<ReturnType<typeof setupTestEnv>>;
	let projectId: ProjectId;
	let notebookId: NotebookId;
	let versionId: VersionId;
	let session: Session;

	beforeEach(async () => {
		env = await setupTestEnv();
		const project = await env.projects.createProject({ name: 'P', description: 'd' }, ACTOR);
		projectId = project.id;
		const created = await env.notebooks.synced.create(
			projectId,
			{
				title: 'Synced',
				description: 'from git',
				repo: 'owner/repo',
				branch: 'main',
				root_path: 'apps',
				entry_notebook: 'dashboard.py',
			},
			ACTOR,
		);
		notebookId = created.meta.id;
		await env.notebooks.synced.sync(projectId, notebookId, {
			repo: 'owner/repo',
			branch: 'main',
			root_path: 'apps',
			commit: 'abc123',
			files: [{ path: 'dashboard.py', bytes: encode('print("before")') }],
		});
		const detail = await env.notebooks.getNotebook(projectId, notebookId);
		if (detail.source.type !== 'git' || !detail.source.current_version_id) {
			throw new Error('expected synced source');
		}
		versionId = detail.source.current_version_id;
		session = makeSession({
			project_id: projectId,
			notebook_id: notebookId,
			source_version_id: versionId,
		});
	});

	function capture(
		sandbox: SandboxInstance,
		overrides: Partial<{
			proposalId: ProposalId;
			session: Session;
			author: UserId;
			targetProposalId: ProposalId;
			workdir: string;
			gitRoot: string;
		}> = {},
	) {
		return env.proposals.captureProposal({
			projectId,
			notebookId,
			session: overrides.session ?? session,
			sandbox,
			workdir: overrides.workdir ?? '/workspace',
			gitRoot: overrides.gitRoot,
			author: overrides.author ?? ACTOR,
			proposalId: overrides.proposalId,
			targetProposalId: overrides.targetProposalId,
		});
	}

	function proxyBucket(
		put: (
			key: string,
			value: string | Uint8Array,
			options?: BucketPutOptions,
		) => ReturnType<Bucket['put']>,
		deleteObject: Bucket['delete'] = (key) => env.bucket.delete(key),
		getObject: Bucket['get'] = (key) => env.bucket.get(key),
	): Bucket {
		return {
			get: getObject,
			head: (key) => env.bucket.head(key),
			put,
			delete: deleteObject,
			list: (options) => env.bucket.list(options),
		};
	}

	function captureWith(
		service: NotebookProposalService,
		sandbox: SandboxInstance,
		proposalId: ProposalId,
	) {
		return service.captureProposal({
			projectId,
			notebookId,
			proposalId,
			session,
			sandbox,
			workdir: '/workspace',
			author: ACTOR,
		});
	}

	function captureWithOutcome(
		service: NotebookProposalService,
		sandbox: SandboxInstance,
		proposalId: ProposalId,
	) {
		return service.captureProposalWithOutcome({
			projectId,
			notebookId,
			proposalId,
			session,
			sandbox,
			workdir: '/workspace',
			author: ACTOR,
		});
	}

	it('captures the changed entry notebook with its immutable git provenance', async () => {
		const { instance } = makeFsSandbox({ files: { 'dashboard.py': 'print("after")' } });
		const proposal = await capture(instance);

		expect(proposal).toMatchObject({
			notebook_id: notebookId,
			base_version_id: versionId,
			capture_strategy: 'entry-notebook',
			source: {
				provider: 'github',
				repo: 'owner/repo',
				branch: 'main',
				root_path: 'apps',
				entry_notebook: 'dashboard.py',
				commit: 'abc123',
			},
			changes: [{ path: 'dashboard.py', operation: 'modify', size_bytes: 14 }],
		});
		expect(
			(await env.proposals.getProposal(projectId, notebookId, proposal.proposal_id)).publication,
		).toEqual(expect.objectContaining({ state: 'pending' }));
	});

	it('reads proposal manifests written before capture strategies were recorded', async () => {
		const proposal = await capture(
			makeFsSandbox({ files: { 'dashboard.py': 'print("after")' } }).instance,
		);
		const proposalPath = paths
			.project(projectId)
			.notebook(notebookId)
			.proposal(proposal.proposal_id).meta;
		const stored = await (
			await env.bucket.get(proposalPath)
		)
			?.json()
			.then(z.record(z.string(), z.unknown()).parse);
		if (!stored) throw new Error('expected proposal');
		delete stored.capture_strategy;
		await env.bucket.put(proposalPath, JSON.stringify(stored));

		await expect(
			env.proposals.getProposal(projectId, notebookId, proposal.proposal_id),
		).resolves.toMatchObject({ proposal: { capture_strategy: 'entry-notebook' } });
	});

	it('captures a subtree checkout relative to the workdir with the Git root trusted', async () => {
		const { instance, exec } = makeGitWorkingTreeSandbox({
			root: '/workspace/python',
			files: { 'dashboard.py': 'print("after")' },
			diff: [['M', 'dashboard.py']],
		});

		const proposal = await capture(instance, {
			workdir: '/workspace/python',
			gitRoot: '/workspace',
		});

		expect(proposal.capture_strategy).toBe('git-working-tree');
		expect(proposal.changes).toEqual([
			expect.objectContaining({ path: 'dashboard.py', operation: 'modify' }),
		]);
		const commands = exec.mock.calls.map(([command]) => command);
		expect(commands).toContainEqual(expect.stringContaining("cd '/workspace' && test -e .git"));
		const gitCommands = commands.filter((command) => command.includes('git -c'));
		expect(gitCommands.length).toBeGreaterThan(0);
		for (const command of gitCommands) {
			expect(command).toContain("cd '/workspace/python' && git -c 'safe.directory=/workspace'");
		}
		expect(commands).toContainEqual(
			expect.stringContaining('diff --name-status -z --no-renames --relative'),
		);
	});

	it('falls back to the entry notebook when the subtree has no Git root', async () => {
		const { instance, exec } = makeGitWorkingTreeSandbox({
			root: '/workspace/python',
			files: { 'dashboard.py': 'print("after")' },
			gitAvailable: false,
		});

		const proposal = await capture(instance, {
			workdir: '/workspace/python',
			gitRoot: '/workspace',
		});

		expect(proposal.capture_strategy).toBe('entry-notebook');
		expect(proposal.changes).toEqual([
			expect.objectContaining({ path: 'dashboard.py', operation: 'modify' }),
		]);
		expect(exec.mock.calls.some(([command]) => command.includes('git -c'))).toBe(false);
	});

	it('refuses a subtree checkout whose pinned commit is missing', async () => {
		const { instance } = makeGitWorkingTreeSandbox({
			root: '/workspace/python',
			files: { 'dashboard.py': 'print("after")' },
			baseCommitAvailable: false,
		});

		await expect(
			capture(instance, { workdir: '/workspace/python', gitRoot: '/workspace' }),
		).rejects.toThrow('The Git working tree does not contain the pinned source commit');
	});

	it('captures tracked and untracked Git working-tree changes together', async () => {
		const base = paths.project(projectId).notebook(notebookId).version(versionId);
		await env.bucket.put(base.workspaceFile('old.txt'), 'old');
		const { instance, exec } = makeGitWorkingTreeSandbox({
			files: {
				'dashboard.py': 'print("after")',
				'new.txt': 'new file',
			},
			diff: [
				['M', 'dashboard.py'],
				['D', 'old.txt'],
			],
			untracked: ['new.txt'],
		});

		const proposal = await capture(instance);

		expect(proposal.capture_strategy).toBe('git-working-tree');
		expect(proposal.changes).toEqual([
			expect.objectContaining({ path: 'dashboard.py', operation: 'modify' }),
			expect.objectContaining({ path: 'new.txt', operation: 'add' }),
			{ path: 'old.txt', operation: 'delete' },
		]);
		expect(exec).toHaveBeenCalledWith(expect.stringContaining('--exclude-standard'));
		const gitCommands = exec.mock.calls
			.map(([command]) => command)
			.filter((command) => command.includes('git -c'));
		expect(gitCommands.length).toBeGreaterThan(0);
		expect(gitCommands.every((command) => command.includes('safe.directory=/workspace'))).toBe(
			true,
		);
		const proposalPaths = paths
			.project(projectId)
			.notebook(notebookId)
			.proposal(proposal.proposal_id);
		expect(await (await env.bucket.get(proposalPaths.change(0)))?.text()).toBe('print("after")');
		expect(await (await env.bucket.get(proposalPaths.change(1)))?.text()).toBe('new file');
		expect(await env.bucket.head(proposalPaths.change(2))).toBeNull();

		const openChangeRequest = vi.fn(async () => ({
			number: 17,
			url: 'https://github.com/owner/repo/pull/17',
			headBranch: `marimohub/${notebookId}/${proposal.proposal_id}`,
			headCommit: 'published-head',
		}));
		await env.proposals.publishChangeRequest({
			projectId,
			notebookId,
			proposalId: proposal.proposal_id,
			publisher: { provider: 'github', openChangeRequest },
			title: 'Workspace update',
			body: '',
		});
		expect(openChangeRequest).toHaveBeenCalledWith(
			expect.objectContaining({
				changes: [
					expect.objectContaining({ path: 'apps/dashboard.py', operation: 'modify' }),
					expect.objectContaining({ path: 'apps/new.txt', operation: 'add' }),
					{ path: 'apps/old.txt', operation: 'delete' },
				],
			}),
		);
	});

	it('ignores deleted Git entries that were excluded from the synced workspace', async () => {
		const { instance } = makeGitWorkingTreeSandbox({
			files: { 'dashboard.py': 'print("after")' },
			diff: [
				['M', 'dashboard.py'],
				['D', 'link-to-data'],
			],
		});

		const proposal = await capture(instance);

		expect(proposal.changes).toEqual([
			expect.objectContaining({ path: 'dashboard.py', operation: 'modify' }),
		]);
	});

	it('treats a workspace with only excluded Git deletions as unchanged', async () => {
		const { instance, exec } = makeGitWorkingTreeSandbox({
			files: { 'dashboard.py': 'print("before")' },
			diff: [
				['D', 'link-to-data'],
				['D', 'device-node'],
			],
		});

		await expect(capture(instance)).rejects.toThrow('no changes');
		expect(exec.mock.calls.some(([command]) => command.includes('os.O_NOFOLLOW'))).toBe(false);
	});

	it('excludes runtime and cache files from Git capture', async () => {
		const ignored = [
			'__marimo__/state.json',
			'.venv/lib/python.py',
			'pkg/__pycache__/module.pyc',
			'node_modules/pkg/index.js',
			'.pytest_cache/v/cache/lastfailed',
			'.git/config',
			'.DS_Store',
		];
		const { instance, calls, exec } = makeGitWorkingTreeSandbox({
			files: Object.fromEntries([...ignored.map((path) => [path, 'runtime']), ['new.txt', 'keep']]),
			untracked: [...ignored, 'new.txt'],
		});

		const proposal = await capture(instance);

		expect(proposal.changes).toEqual([
			expect.objectContaining({ path: 'new.txt', operation: 'add' }),
		]);
		expect(calls.readFile).toHaveLength(0);
		const commands = exec.mock.calls.map(([command]) => command).join('\n');
		for (const pathspec of [
			'.git',
			'.ipynb_checkpoints',
			'.mypy_cache',
			'.pytest_cache',
			'.ruff_cache',
			'.venv',
			'__marimo__',
			'__pycache__',
			'node_modules',
		].map((name) => `:(exclude,glob)**/${name}/**`)) {
			expect(commands).toContain(shellQuote(pathspec));
		}
		expect(commands).toContain(shellQuote(':(exclude,glob)**/.DS_Store'));
		const reads = exec.mock.calls
			.map(([command]) => command)
			.filter((command) => command.includes('os.O_NOFOLLOW'));
		expect(reads).toHaveLength(1);
		expect(reads[0]).toMatch(
			new RegExp(` ${shellQuote('/workspace')} ${shellQuote('new.txt')} ${MAX_REQUEST_BYTES}$`),
		);
	});

	it('captures binary Git files byte for byte', async () => {
		const bytes = Uint8Array.from([0, 255, 128, 10, 13, 1]);
		const { instance } = makeGitWorkingTreeSandbox({
			files: { 'asset.bin': bytes },
			untracked: ['asset.bin'],
		});

		const proposal = await capture(instance);
		const stored = await (
			await env.bucket.get(
				paths.project(projectId).notebook(notebookId).proposal(proposal.proposal_id).change(0),
			)
		)?.bytes();

		expect(stored).toEqual(bytes);
	});

	it('falls back to entry-notebook capture when Git cannot resolve the pinned commit', async () => {
		const { instance, exec } = makeGitWorkingTreeSandbox({
			files: { 'dashboard.py': 'print("after")' },
			gitAvailable: false,
		});

		await expect(capture(instance)).resolves.toMatchObject({
			capture_strategy: 'entry-notebook',
			changes: [expect.objectContaining({ path: 'dashboard.py' })],
		});
		expect(exec).toHaveBeenCalledOnce();
	});

	it('does not silently fall back after selecting Git capture', async () => {
		const { instance } = makeGitWorkingTreeSandbox({
			files: { 'dashboard.py': 'print("after")' },
			diffFails: true,
		});

		await expect(capture(instance)).rejects.toThrow(
			'Could not inspect the Git working tree: diff failed',
		);
	});

	it('does not silently fall back when the pinned commit is absent from a Git working tree', async () => {
		const { instance, calls } = makeGitWorkingTreeSandbox({
			files: { 'dashboard.py': 'print("after")' },
			baseCommitAvailable: false,
		});

		await expect(capture(instance)).rejects.toThrow(
			'does not contain the pinned source commit: unknown revision',
		);
		expect(calls.readFile).toHaveLength(0);
	});

	it('includes git stderr when the working tree is untrusted', async () => {
		const { instance, calls, exec } = makeGitWorkingTreeSandbox({
			files: { 'dashboard.py': 'print("after")' },
			baseCommitAvailable: false,
			baseCommitStderr: "fatal: detected dubious ownership in repository at '/workspace'",
		});

		await expect(capture(instance)).rejects.toThrow('dubious ownership');
		expect(calls.readFile).toHaveLength(0);
		expect(exec).toHaveBeenCalledWith(expect.stringContaining('safe.directory=/workspace'));
	});

	it('rejects an invalid commit returned by Git', async () => {
		const { instance, calls } = makeGitWorkingTreeSandbox({
			files: { 'dashboard.py': 'print("after")' },
			baseCommitOutput: 'not-a-commit\n',
		});

		await expect(capture(instance)).rejects.toThrow('invalid pinned source commit');
		expect(calls.readFile).toHaveLength(0);
	});

	it('supports a delete-only Git proposal and an empty payload marker', async () => {
		const base = paths.project(projectId).notebook(notebookId).version(versionId);
		await env.bucket.put(base.workspaceFile('old.txt'), 'old');
		const { instance } = makeGitWorkingTreeSandbox({
			files: { 'dashboard.py': 'print("before")' },
			diff: [['D', 'old.txt']],
		});

		const proposal = await capture(instance);
		const marker = await (
			await env.bucket.get(paths.proposalPayloadMarker(projectId, notebookId, proposal.proposal_id))
		)
			?.json()
			.then(z.object({ change_indexes: z.array(z.number()) }).parse);

		expect(proposal.changes).toEqual([{ path: 'old.txt', operation: 'delete' }]);
		expect(marker?.change_indexes).toEqual([]);
	});

	it('ignores a mode-only tracked change whose bytes match the synced version', async () => {
		const { instance, calls, exec } = makeGitWorkingTreeSandbox({
			files: { 'dashboard.py': 'print("before")' },
			diff: [['M', 'dashboard.py']],
		});

		await expect(capture(instance)).rejects.toThrow('no changes');
		expect(calls.readFile).toHaveLength(0);
		expect(exec).toHaveBeenCalledWith(
			expect.stringMatching(
				new RegExp(
					` ${shellQuote('/workspace')} ${shellQuote('dashboard.py')} ${MAX_REQUEST_BYTES}$`,
				),
			),
			{ timeout: 60_000 },
		);
	});

	it('treats a tracked deletion recreated as untracked content as a modification', async () => {
		const { instance } = makeGitWorkingTreeSandbox({
			files: { 'dashboard.py': 'print("recreated")' },
			diff: [['D', 'dashboard.py']],
			untracked: ['dashboard.py'],
		});

		await expect(capture(instance)).resolves.toMatchObject({
			changes: [expect.objectContaining({ path: 'dashboard.py', operation: 'modify' })],
		});
	});

	it.each([
		['an unsafe path', { diff: [['M', '../secret.txt']] }, 'Invalid Git change path'],
		[
			'a control character in a path',
			{ untracked: ['line\nbreak.txt'] },
			'Invalid Git change path',
		],
		['an unsupported type change', { diff: [['T', 'dashboard.py']] }, 'is not supported'],
		['a truncated diff record', { diffOutput: 'M\0dashboard.py' }, 'malformed diff output'],
		[
			'a truncated untracked record',
			{ untrackedOutput: 'new.txt' },
			'malformed untracked-file output',
		],
	] as const)('rejects %s from Git', async (_label, options, message) => {
		const { instance } = makeGitWorkingTreeSandbox({
			files: { 'dashboard.py': 'changed', 'new.txt': 'new' },
			...options,
		});
		await expect(capture(instance)).rejects.toThrow(message);
	});

	it('rejects a tracked modification outside the immutable synced source version', async () => {
		const { instance, calls } = makeGitWorkingTreeSandbox({
			files: { 'dashboard.py': 'print("before")', 'unknown.txt': 'changed' },
			diff: [['M', 'unknown.txt']],
		});

		await expect(capture(instance)).rejects.toThrow('missing from the synced source version');
		expect(calls.readFile).toHaveLength(0);
	});

	it('rejects changed symlinks without reading through them', async () => {
		const { instance, exec } = makeGitWorkingTreeSandbox({
			files: { 'dashboard.py': 'print("before")', 'link.txt': 'target bytes' },
			untracked: ['link.txt'],
			secureReadFailures: ['link.txt'],
		});

		await expect(capture(instance)).rejects.toThrow('Could not securely read changed file');
		expect(exec).toHaveBeenCalledWith(expect.stringContaining('os.O_NOFOLLOW'), {
			timeout: 60_000,
		});
	});

	it('rejects changed files beneath symlinked directories without reading through them', async () => {
		const { instance, exec } = makeGitWorkingTreeSandbox({
			files: { 'linked/new.txt': 'outside bytes' },
			untracked: ['linked/new.txt'],
			secureReadFailures: ['linked/new.txt'],
		});

		await expect(capture(instance)).rejects.toThrow('Could not securely read changed file');
		expect(exec).toHaveBeenCalledWith(expect.stringContaining('os.O_DIRECTORY'), {
			timeout: 60_000,
		});
	});

	it('captures changed files through no-follow directory descriptors', async () => {
		const { instance, exec } = makeGitWorkingTreeSandbox({
			files: { 'nested/new.txt': 'new bytes' },
			untracked: ['nested/new.txt'],
		});

		await expect(capture(instance)).resolves.toMatchObject({
			changes: [expect.objectContaining({ path: 'nested/new.txt', operation: 'add' })],
		});
		expect(exec).toHaveBeenCalledWith(
			expect.stringMatching(
				new RegExp(
					`os\\.O_NOFOLLOW[\\s\\S]* ${shellQuote('/workspace')} ${shellQuote('nested/new.txt')} ${MAX_REQUEST_BYTES}$`,
				),
			),
			{ timeout: 60_000 },
		);
	});

	it('does not retain directory listings while capturing many nested files', async () => {
		const changedPaths = Array.from(
			{ length: 100 },
			(_, index) => `generated/shared/deep/file-${index}.txt`,
		);
		const sandbox = makeGitWorkingTreeSandbox({
			files: Object.fromEntries(changedPaths.map((path) => [path, path])),
			untracked: changedPaths,
		});
		const listFiles = vi.fn<SandboxInstance['listFiles']>(async () => {
			throw new Error('Git capture must not list directories');
		});

		const proposal = await capture({ ...sandbox.instance, listFiles });
		expect(proposal.changes).toHaveLength(changedPaths.length);
		expect(proposal.changes).toContainEqual(
			expect.objectContaining({ path: changedPaths[0], operation: 'add' }),
		);
		expect(listFiles).not.toHaveBeenCalled();
		expect(
			sandbox.exec.mock.calls.filter(([command]) => command.includes('os.O_NOFOLLOW')),
		).toHaveLength(changedPaths.length);
	});

	it('rejects a parent replaced by a symlink between changed-file reads', async () => {
		const workdir = mkdtempSync(join(tmpdir(), 'marimohub-proposal-'));
		const outside = mkdtempSync(join(tmpdir(), 'marimohub-proposal-outside-'));
		try {
			mkdirSync(join(workdir, 'nested'));
			writeFileSync(join(workdir, 'nested', 'first.txt'), 'inside first');
			writeFileSync(join(workdir, 'nested', 'second.txt'), 'inside second');
			writeFileSync(join(outside, 'second.txt'), 'outside secret');
			const sandbox = makeGitWorkingTreeSandbox({
				files: {
					'nested/first.txt': 'inside first',
					'nested/second.txt': 'inside second',
				},
				untracked: ['nested/first.txt', 'nested/second.txt'],
			});
			let secureReads = 0;
			let racedStdout = '';
			const exec = vi.fn<SandboxInstance['exec']>(async (command) => {
				if (!command.includes('os.O_NOFOLLOW')) return sandbox.instance.exec(command);
				secureReads++;
				if (secureReads === 2) {
					renameSync(join(workdir, 'nested'), join(workdir, 'original'));
					symlinkSync(outside, join(workdir, 'nested'), 'dir');
				}
				const result = runShellCommand(command);
				if (secureReads === 2) racedStdout = result.stdout;
				return result;
			});

			await expect(capture({ ...sandbox.instance, exec }, { workdir })).rejects.toThrow(
				'Could not securely read changed file nested/second.txt',
			);
			expect(secureReads).toBe(2);
			expect(racedStdout).toBe('');
		} finally {
			rmSync(workdir, { recursive: true, force: true });
			rmSync(outside, { recursive: true, force: true });
		}
	});

	it('rejects a changed FIFO without blocking', async () => {
		const workdir = mkdtempSync(join(tmpdir(), 'marimohub-proposal-fifo-'));
		try {
			const fifo = join(workdir, 'pipe');
			const created = spawnSync('mkfifo', [fifo]);
			if (created.status !== 0) throw new Error('mkfifo failed');
			const sandbox = makeGitWorkingTreeSandbox({ files: { pipe: '' }, untracked: ['pipe'] });
			const exec = vi.fn<SandboxInstance['exec']>(async (command) =>
				command.includes('os.O_NOFOLLOW')
					? runShellCommand(command)
					: sandbox.instance.exec(command),
			);

			await expect(capture({ ...sandbox.instance, exec }, { workdir })).rejects.toThrow(
				'Could not securely read changed file pipe',
			);
			expect(exec).toHaveBeenCalledWith(expect.stringContaining('os.O_NONBLOCK'), {
				timeout: 60_000,
			});
		} finally {
			rmSync(workdir, { recursive: true, force: true });
		}
	});

	it('bounds the number of Git changes before reading their content', async () => {
		const untracked = Array.from({ length: 1_001 }, (_, index) => `generated/${index}.txt`);
		const { instance, calls } = makeGitWorkingTreeSandbox({ files: {}, untracked });

		await expect(capture(instance)).rejects.toThrow('1000-change limit');
		expect(calls.readFile).toHaveLength(0);
	});

	it(
		'bounds the combined content size across Git changes',
		async () => {
			const halfPlusOne = Math.floor(MAX_REQUEST_BYTES / 2) + 1;
			const { instance } = makeGitWorkingTreeSandbox({
				files: {
					'one.bin': new Uint8Array(halfPlusOne),
					'two.bin': new Uint8Array(halfPlusOne),
				},
				untracked: ['one.bin', 'two.bin'],
			});

			await expect(capture(instance)).rejects.toThrow(
				`Proposal changes exceed the ${MAX_REQUEST_BYTES}-byte limit`,
			);
		},
		LARGE_CONTENT_TEST_TIMEOUT_MS,
	);

	it(
		'enforces the byte limit after reading Git content',
		async () => {
			const { instance } = makeGitWorkingTreeSandbox({
				files: { 'oversized.bin': new Uint8Array(MAX_REQUEST_BYTES + 1) },
				untracked: ['oversized.bin'],
				sizes: { 'oversized.bin': 1 },
			});

			await expect(capture(instance)).rejects.toThrow(
				`exceeds the ${MAX_REQUEST_BYTES}-byte limit`,
			);
		},
		LARGE_CONTENT_TEST_TIMEOUT_MS,
	);

	it('inspects the entry notebook through its parent directory', async () => {
		const { instance } = makeFsSandbox({ files: { 'dashboard.py': 'print("after")' } });
		const listFiles = vi.fn<SandboxInstance['listFiles']>(async (path, options) => {
			if (path !== '/workspace') return { success: true, files: [] };
			const result = await instance.listFiles(path, options);
			if (!result.success) return result;
			return {
				success: true,
				files: result.files.map((file) => ({
					...file,
					absolutePath: `/provider-specific-root/${file.name}`,
				})),
			};
		});

		await expect(capture({ ...instance, listFiles })).resolves.toMatchObject({
			base_version_id: versionId,
		});
		expect(listFiles).toHaveBeenCalledExactlyOnceWith('/workspace', { includeHidden: true });
	});

	it('does not create a proposal for unchanged content', async () => {
		const { instance } = makeFsSandbox({ files: { 'dashboard.py': 'print("before")' } });
		await expect(capture(instance)).rejects.toThrow('no changes');
	});

	it('enforces the byte limit after reading content from the sandbox', async () => {
		const { instance } = makeFsSandbox({
			files: { 'dashboard.py': new Uint8Array(MAX_REQUEST_BYTES + 1) },
			sizes: { 'dashboard.py': 1 },
		});
		await expect(capture(instance)).rejects.toThrow(`exceeds the ${MAX_REQUEST_BYTES}-byte limit`);
	});

	it('fences concurrent personal publications and rejects cross-user retries', async () => {
		const { instance } = makeFsSandbox({ files: { 'dashboard.py': 'print("personal")' } });
		const proposal = await capture(instance);
		const publicationKey = paths
			.project(projectId)
			.notebook(notebookId)
			.proposal(proposal.proposal_id).publication;
		const stored = await (await env.bucket.get(publicationKey))!
			.json()
			.then(z.record(z.string(), z.unknown()).parse);
		const actor = {
			kind: 'user' as const,
			verification: 'required' as const,
			userId: ACTOR,
			connectionId: 'original',
			generation: 'generation',
			accountId: '123',
		};
		await env.bucket.put(publicationKey, JSON.stringify({ ...stored, publication_actor: actor }));
		const gate = deferred<void>();
		const openChangeRequest = vi.fn<SourceControlPublisher['openChangeRequest']>(async (input) => {
			await input.preparation?.assertCurrent?.();
			await gate.promise;
			await input.preparation?.assertCurrent?.();
			return {
				number: 17,
				url: 'https://github.com/owner/repo/pull/17',
				headBranch: input.headBranch,
				headCommit: 'personal',
				verification: {
					status: 'verified',
					commit: 'personal',
					url: 'https://github.com/owner/repo/commit/personal',
				},
			};
		});
		const getPublisher = vi.fn(() => ({ provider: 'github', openChangeRequest }));
		const registry = {
			getPublisher,
			getReader: vi.fn<SourceControlRegistry['getReader']>(),
			publisherProviders: () => ['github'],
			readerProviders: () => [],
			pullSourceProviders: () => [],
		};
		const service = new NotebookProposalService(env.bucket, undefined, registry);
		const input = {
			projectId,
			notebookId,
			proposalId: proposal.proposal_id,
			actor: ACTOR,
			title: 'Personal',
			body: '',
			authorize: vi.fn(async () => {}),
		};
		await expect(
			service.publishChangeRequest({ ...input, actor: uid('user-other') }),
		).rejects.toThrow('original author');
		const first = service.publishChangeRequest(input);
		await vi.waitFor(() => expect(openChangeRequest).toHaveBeenCalledOnce());
		await expect(service.publishChangeRequest(input)).rejects.toThrow('already running');
		gate.resolve();
		expect(await first).toMatchObject({ verification: { status: 'verified', commit: 'personal' } });
		expect(getPublisher).toHaveBeenCalledWith('github', projectId, actor);
		expect(input.authorize.mock.calls.length).toBeGreaterThanOrEqual(2);
		await service.publishChangeRequest({ ...input, actor: uid('user-other') });
		expect(openChangeRequest).toHaveBeenCalledOnce();
	});

	it('shares lease checks across concurrent per-file requests and renews only near expiry', async () => {
		const { instance } = makeFsSandbox({ files: { 'dashboard.py': 'print("personal")' } });
		const proposal = await capture(instance);
		const publicationKey = paths
			.project(projectId)
			.notebook(notebookId)
			.proposal(proposal.proposal_id).publication;
		const stored = await (await env.bucket.get(publicationKey))!
			.json()
			.then(z.record(z.string(), z.unknown()).parse);
		await env.bucket.put(
			publicationKey,
			JSON.stringify({
				...stored,
				publication_actor: {
					kind: 'user',
					verification: 'required',
					userId: ACTOR,
					connectionId: 'original',
					generation: 'generation',
					accountId: '123',
				},
			}),
		);
		const put = vi.spyOn(env.bucket, 'put');
		const leaseWrites = () =>
			put.mock.calls.filter(
				([key, body]) => key === publicationKey && String(body).includes('publication_lease'),
			).length;
		let now = Date.now();
		const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
		try {
			const openChangeRequest = vi.fn<SourceControlPublisher['openChangeRequest']>(
				async (input) => {
					for (let batch = 0; batch < 5; batch++)
						await Promise.all(Array.from({ length: 8 }, () => input.preparation!.assertCurrent!()));
					expect(leaseWrites()).toBe(1);
					now += 61_000;
					await Promise.all(Array.from({ length: 8 }, () => input.preparation!.assertCurrent!()));
					expect(leaseWrites()).toBe(2);
					return {
						number: 17,
						url: 'https://github.com/owner/repo/pull/17',
						headBranch: input.headBranch,
						headCommit: 'personal',
						verification: {
							status: 'verified',
							commit: 'personal',
							url: 'https://github.com/owner/repo/commit/personal',
						},
					};
				},
			);
			const service = new NotebookProposalService(env.bucket, undefined, {
				getPublisher: vi.fn(() => ({ provider: 'github', openChangeRequest })),
				getReader: vi.fn<SourceControlRegistry['getReader']>(),
				publisherProviders: () => ['github'],
				readerProviders: () => [],
				pullSourceProviders: () => [],
			});
			await expect(
				service.publishChangeRequest({
					projectId,
					notebookId,
					proposalId: proposal.proposal_id,
					actor: ACTOR,
					title: 'Personal',
					body: '',
				}),
			).resolves.toMatchObject({ number: 17 });
			expect(openChangeRequest).toHaveBeenCalledOnce();
		} finally {
			clock.mockRestore();
			put.mockRestore();
		}
	});

	it('publishes a repo-relative change and returns the stored PR on retry', async () => {
		const { instance } = makeFsSandbox({ files: { 'dashboard.py': 'print("after")' } });
		const proposal = await capture(instance);
		const openChangeRequest = vi.fn(async () => ({
			number: 17,
			url: 'https://github.com/owner/repo/pull/17',
			headBranch: `marimohub/${notebookId}/${proposal.proposal_id}`,
			headCommit: 'def456',
		}));
		const publisher: SourceControlPublisher = { provider: 'github', openChangeRequest };
		const input = {
			projectId,
			notebookId,
			proposalId: proposal.proposal_id as ProposalId,
			publisher,
			title: 'Update dashboard',
			body: 'Created by marimohub',
		};

		const first = await env.proposals.publishChangeRequest(input);
		const { publisher: _publisher, ...retryInput } = input;
		const second = await env.proposals.publishChangeRequest(retryInput);
		const reusable = await env.proposals.getReusableProposal(
			projectId,
			notebookId,
			proposal.proposal_id,
		);

		expect(second).toEqual(first);
		expect(reusable?.proposal).toEqual(proposal);
		expect(reusable?.publication.state).toBe('published');
		expect(openChangeRequest).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({
				repository: 'owner/repo',
				baseBranch: 'main',
				baseCommit: 'abc123',
				draft: true,
				changes: [expect.objectContaining({ path: 'apps/dashboard.py', operation: 'modify' })],
			}),
		);
	});

	it('records capture, publish, failure, latency, and reuse metrics', async () => {
		const histogram = vi.fn<NonNullable<Metrics['histogram']>>();
		const metrics: Metrics = {
			increment: vi.fn(),
			gauge: vi.fn(),
			histogram,
		};
		const service = new NotebookProposalService(env.bucket, metrics);
		const proposal = await captureWith(
			service,
			makeFsSandbox({ files: { 'dashboard.py': 'print("after")' } }).instance,
			createProposalId(),
		);
		const openChangeRequest = vi
			.fn<SourceControlPublisher['openChangeRequest']>()
			.mockRejectedValueOnce(
				markSourceControlPublishFailure(new UnavailableError('GitHub rejected the push'), {
					provider: 'github',
					stage: 'push',
					status: 403,
				}),
			)
			.mockImplementation(async (input) => ({
				number: 17,
				url: 'https://github.com/owner/repo/pull/17',
				headBranch: input.headBranch,
				headCommit: 'published-head',
			}));
		const publishInput = {
			projectId,
			notebookId,
			proposalId: proposal.proposal_id,
			publisher: { provider: 'github', openChangeRequest } satisfies SourceControlPublisher,
			title: 'Update dashboard',
			body: '',
		};

		await expect(service.publishChangeRequest(publishInput)).rejects.toThrow(
			'GitHub rejected the push',
		);
		await expect(service.publishChangeRequest(publishInput)).resolves.toMatchObject({ number: 17 });
		await service.getReusableProposal(projectId, notebookId, proposal.proposal_id);

		expect(vi.mocked(metrics.increment).mock.calls).toEqual(
			expect.arrayContaining([
				['change_requests.captured', 1, { provider: 'github' }],
				['change_requests.failed', 1, { provider: 'github', stage: 'push' }],
				['change_requests.published', 1, { provider: 'github' }],
				['change_requests.reused', 1, { provider: 'github', state: 'published' }],
			]),
		);
		expect(histogram.mock.calls).toEqual(
			expect.arrayContaining([
				['change_requests.capture_size_bytes', expect.any(Number), { provider: 'github' }],
				[
					'change_requests.publish_latency_ms',
					expect.any(Number),
					{ provider: 'github', stage: 'push', outcome: 'failure' },
				],
				[
					'change_requests.publish_latency_ms',
					expect.any(Number),
					{ provider: 'github', outcome: 'success' },
				],
			]),
		);
	});

	it('does not record a capture when persistence fails after proposal metadata is written', async () => {
		const histogram = vi.fn<NonNullable<Metrics['histogram']>>();
		const metrics: Metrics = {
			increment: vi.fn(),
			gauge: vi.fn(),
			histogram,
		};
		const proposalId = createProposalId();
		const publicationPath = paths
			.project(projectId)
			.notebook(notebookId)
			.proposal(proposalId).publication;
		const bucket = proxyBucket(async (key, value, options) => {
			if (key === publicationPath) throw new Error('publication write failed');
			return env.bucket.put(key, value, options);
		});
		const service = new NotebookProposalService(bucket, metrics);

		await expect(
			captureWith(
				service,
				makeFsSandbox({ files: { 'dashboard.py': 'print("after")' } }).instance,
				proposalId,
			),
		).rejects.toThrow('publication write failed');

		expect(vi.mocked(metrics.increment).mock.calls.map(([name]) => name)).not.toContain(
			'change_requests.captured',
		);
		expect(histogram.mock.calls.map(([name]) => name)).not.toContain(
			'change_requests.capture_size_bytes',
		);
	});

	it('publishes a new proposal to an existing change request', async () => {
		const initial = await capture(
			makeFsSandbox({ files: { 'dashboard.py': 'print("first")' } }).instance,
		);
		const headBranch = `marimohub/${notebookId}/${initial.proposal_id}`;
		const openChangeRequest = vi.fn(async () => ({
			number: 17,
			url: 'https://github.com/owner/repo/pull/17',
			headBranch,
			headCommit: 'first-head',
		}));
		const updateChangeRequest = vi.fn(async () => ({
			number: 17,
			url: 'https://github.com/owner/repo/pull/17',
			headBranch,
			headCommit: 'second-head',
		}));
		const publisher: SourceControlPublisher = {
			provider: 'github',
			openChangeRequest,
			updateChangeRequest,
		};
		await env.proposals.publishChangeRequest({
			projectId,
			notebookId,
			proposalId: initial.proposal_id,
			publisher,
			title: 'Initial update',
			body: '',
		});

		const update = await capture(
			makeFsSandbox({ files: { 'dashboard.py': 'print("second")' } }).instance,
			{ targetProposalId: initial.proposal_id },
		);
		const result = await env.proposals.publishChangeRequest({
			projectId,
			notebookId,
			proposalId: update.proposal_id,
			publisher,
			title: 'Second update',
			body: '',
		});

		expect(update.target_proposal_id).toBe(initial.proposal_id);
		expect(result).toMatchObject({ number: 17, headBranch, headCommit: 'second-head' });
		expect(openChangeRequest).toHaveBeenCalledOnce();
		expect(updateChangeRequest).toHaveBeenCalledWith(
			expect.objectContaining({
				baseCommit: 'abc123',
				changeRequest: expect.objectContaining({
					number: 17,
					headBranch,
					headCommit: 'first-head',
				}),
				changes: [expect.objectContaining({ path: 'apps/dashboard.py' })],
			}),
		);
	});

	it('does not silently open a new change request when updates are unsupported', async () => {
		const initial = await capture(
			makeFsSandbox({ files: { 'dashboard.py': 'print("first")' } }).instance,
		);
		const headBranch = `marimohub/${notebookId}/${initial.proposal_id}`;
		const openChangeRequest = vi.fn(async () => ({
			number: 17,
			url: 'https://github.com/owner/repo/pull/17',
			headBranch,
			headCommit: 'first-head',
		}));
		const publisher: SourceControlPublisher = { provider: 'github', openChangeRequest };
		await env.proposals.publishChangeRequest({
			projectId,
			notebookId,
			proposalId: initial.proposal_id,
			publisher,
			title: 'Initial update',
			body: '',
		});
		const update = await capture(
			makeFsSandbox({ files: { 'dashboard.py': 'print("second")' } }).instance,
			{ targetProposalId: initial.proposal_id },
		);

		await expect(
			env.proposals.publishChangeRequest({
				projectId,
				notebookId,
				proposalId: update.proposal_id,
				publisher,
				title: 'Second update',
				body: '',
			}),
		).rejects.toThrow('Updating change requests is not configured');
		expect(openChangeRequest).toHaveBeenCalledOnce();
	});

	it('rejects an update whose target proposal is still pending', async () => {
		const target = await capture(
			makeFsSandbox({ files: { 'dashboard.py': 'print("first")' } }).instance,
		);
		const update = await capture(
			makeFsSandbox({ files: { 'dashboard.py': 'print("second")' } }).instance,
			{ targetProposalId: target.proposal_id },
		);
		const publisher: SourceControlPublisher = {
			provider: 'github',
			openChangeRequest: vi.fn(),
			updateChangeRequest: vi.fn(),
		};

		await expect(
			env.proposals.publishChangeRequest({
				projectId,
				notebookId,
				proposalId: update.proposal_id,
				publisher,
				title: 'Second update',
				body: '',
			}),
		).rejects.toThrow('target proposal has no published change request');
		expect(publisher.openChangeRequest).not.toHaveBeenCalled();
		expect(publisher.updateChangeRequest).not.toHaveBeenCalled();
	});

	it('rejects a provider update that substitutes another change request', async () => {
		const initial = await capture(
			makeFsSandbox({ files: { 'dashboard.py': 'print("first")' } }).instance,
		);
		const headBranch = `marimohub/${notebookId}/${initial.proposal_id}`;
		const publisher: SourceControlPublisher = {
			provider: 'github',
			openChangeRequest: vi.fn(async () => ({
				number: 17,
				url: 'https://github.com/owner/repo/pull/17',
				headBranch,
				headCommit: 'first-head',
			})),
			updateChangeRequest: vi.fn(async () => ({
				number: 18,
				url: 'https://github.com/owner/repo/pull/18',
				headBranch,
				headCommit: 'second-head',
			})),
		};
		await env.proposals.publishChangeRequest({
			projectId,
			notebookId,
			proposalId: initial.proposal_id,
			publisher,
			title: 'Initial update',
			body: '',
		});
		const update = await capture(
			makeFsSandbox({ files: { 'dashboard.py': 'print("second")' } }).instance,
			{ targetProposalId: initial.proposal_id },
		);

		await expect(
			env.proposals.publishChangeRequest({
				projectId,
				notebookId,
				proposalId: update.proposal_id,
				publisher,
				title: 'Second update',
				body: '',
			}),
		).rejects.toThrow('provider returned an invalid change request');
		expect(
			(await env.proposals.getProposal(projectId, notebookId, update.proposal_id)).publication
				.state,
		).toBe('pending');
	});

	it('keeps the target proposal immutable across capture retries', async () => {
		const proposalId = createProposalId();
		const firstTarget = createProposalId();
		const sandbox = makeFsSandbox({ files: { 'dashboard.py': 'print("after")' } }).instance;
		await capture(sandbox, { proposalId, targetProposalId: firstTarget });

		await expect(
			capture(sandbox, { proposalId, targetProposalId: createProposalId() }),
		).rejects.toThrow('different source revision');
		const stored = await env.proposals.getProposal(projectId, notebookId, proposalId);
		expect(stored.proposal.target_proposal_id).toBe(firstTarget);
	});

	it('chains updates through the latest published proposal and replays without a publisher', async () => {
		const initial = await capture(
			makeFsSandbox({ files: { 'dashboard.py': 'print("first")' } }).instance,
		);
		const headBranch = `marimohub/${notebookId}/${initial.proposal_id}`;
		let updateCount = 0;
		const updateChangeRequest = vi.fn<NonNullable<SourceControlPublisher['updateChangeRequest']>>(
			async (input) => ({
				...input.changeRequest,
				headCommit: `updated-head-${++updateCount}`,
			}),
		);
		const publisher: SourceControlPublisher = {
			provider: 'github',
			openChangeRequest: vi.fn(async () => ({
				number: 17,
				url: 'https://github.com/owner/repo/pull/17',
				headBranch,
				headCommit: 'initial-head',
			})),
			updateChangeRequest,
		};
		await env.proposals.publishChangeRequest({
			projectId,
			notebookId,
			proposalId: initial.proposal_id,
			publisher,
			title: 'Initial update',
			body: '',
		});
		const firstUpdate = await capture(
			makeFsSandbox({ files: { 'dashboard.py': 'print("second")' } }).instance,
			{ targetProposalId: initial.proposal_id },
		);
		const firstResult = await env.proposals.publishChangeRequest({
			projectId,
			notebookId,
			proposalId: firstUpdate.proposal_id,
			publisher,
			title: 'Second update',
			body: '',
		});
		const replay = await env.proposals.publishChangeRequest({
			projectId,
			notebookId,
			proposalId: firstUpdate.proposal_id,
			title: 'Ignored on replay',
			body: 'Ignored on replay',
		});
		const secondUpdate = await capture(
			makeFsSandbox({ files: { 'dashboard.py': 'print("third")' } }).instance,
			{ targetProposalId: firstUpdate.proposal_id },
		);
		const secondResult = await env.proposals.publishChangeRequest({
			projectId,
			notebookId,
			proposalId: secondUpdate.proposal_id,
			publisher,
			title: 'Third update',
			body: '',
		});
		const staleReplay = await env.proposals.publishChangeRequest({
			projectId,
			notebookId,
			proposalId: firstUpdate.proposal_id,
			title: 'Ignored stale replay',
			body: 'Ignored stale replay',
		});
		const updateFromRoot = await capture(
			makeFsSandbox({ files: { 'dashboard.py': 'print("fourth")' } }).instance,
			{ targetProposalId: initial.proposal_id },
		);
		await env.proposals.publishChangeRequest({
			projectId,
			notebookId,
			proposalId: updateFromRoot.proposal_id,
			publisher,
			title: 'Fourth update',
			body: '',
		});

		expect(replay).toEqual(firstResult);
		expect(staleReplay).toEqual(firstResult);
		expect(secondResult.headCommit).toBe('updated-head-2');
		expect(updateChangeRequest).toHaveBeenCalledTimes(3);
		expect(updateChangeRequest.mock.calls[1]?.[0].changeRequest).toMatchObject({
			number: 17,
			headBranch,
			headCommit: 'updated-head-1',
		});
		expect(updateChangeRequest.mock.calls[2]?.[0].changeRequest).toMatchObject({
			number: 17,
			headBranch,
			headCommit: 'updated-head-2',
		});
		expect(
			(await env.proposals.getProposal(projectId, notebookId, initial.proposal_id)).publication,
		).toMatchObject({ state: 'published', change_request: { head_commit: 'updated-head-3' } });
	});

	it('repairs a legacy update chain whose root publication has a stale head', async () => {
		const initial = await capture(
			makeFsSandbox({ files: { 'dashboard.py': 'print("first")' } }).instance,
		);
		const headBranch = `marimohub/${notebookId}/${initial.proposal_id}`;
		let updateCount = 0;
		const updateChangeRequest = vi.fn<NonNullable<SourceControlPublisher['updateChangeRequest']>>(
			async (input) => ({
				...input.changeRequest,
				headCommit: `updated-head-${++updateCount}`,
			}),
		);
		const publisher: SourceControlPublisher = {
			provider: 'github',
			openChangeRequest: vi.fn(async () => ({
				number: 17,
				url: 'https://github.com/owner/repo/pull/17',
				headBranch,
				headCommit: 'initial-head',
			})),
			updateChangeRequest,
		};
		await env.proposals.publishChangeRequest({
			projectId,
			notebookId,
			proposalId: initial.proposal_id,
			publisher,
			title: 'Initial update',
			body: '',
		});
		const rootPublicationPath = paths
			.project(projectId)
			.notebook(notebookId)
			.proposal(initial.proposal_id).publication;
		const initialPublication = await env.bucket.get(rootPublicationPath);
		if (!initialPublication) throw new Error('expected root publication');
		const initialPublicationBody = await initialPublication.text();

		const legacyUpdate = await capture(
			makeFsSandbox({ files: { 'dashboard.py': 'print("second")' } }).instance,
			{ targetProposalId: initial.proposal_id },
		);
		await env.proposals.publishChangeRequest({
			projectId,
			notebookId,
			proposalId: legacyUpdate.proposal_id,
			publisher,
			title: 'Second update',
			body: '',
		});
		await env.bucket.put(rootPublicationPath, initialPublicationBody);

		const nextUpdate = await capture(
			makeFsSandbox({ files: { 'dashboard.py': 'print("third")' } }).instance,
			{ targetProposalId: legacyUpdate.proposal_id },
		);
		await env.proposals.publishChangeRequest({
			projectId,
			notebookId,
			proposalId: nextUpdate.proposal_id,
			publisher,
			title: 'Third update',
			body: '',
		});
		const updateFromRoot = await capture(
			makeFsSandbox({ files: { 'dashboard.py': 'print("fourth")' } }).instance,
			{ targetProposalId: initial.proposal_id },
		);
		await env.proposals.publishChangeRequest({
			projectId,
			notebookId,
			proposalId: updateFromRoot.proposal_id,
			publisher,
			title: 'Fourth update',
			body: '',
		});

		expect(updateChangeRequest).toHaveBeenCalledTimes(3);
		expect(updateChangeRequest.mock.calls[1]?.[0].changeRequest.headCommit).toBe('updated-head-1');
		expect(updateChangeRequest.mock.calls[2]?.[0].changeRequest.headCommit).toBe('updated-head-2');
	});

	it('repairs the shared head on replay after its publication write fails', async () => {
		const initial = await capture(
			makeFsSandbox({ files: { 'dashboard.py': 'print("first")' } }).instance,
		);
		const headBranch = `marimohub/${notebookId}/${initial.proposal_id}`;
		const updateChangeRequest = vi.fn(async () => ({
			number: 17,
			url: 'https://github.com/owner/repo/pull/17',
			headBranch,
			headCommit: 'updated-head',
		}));
		const publisher: SourceControlPublisher = {
			provider: 'github',
			openChangeRequest: vi.fn(async () => ({
				number: 17,
				url: 'https://github.com/owner/repo/pull/17',
				headBranch,
				headCommit: 'initial-head',
			})),
			updateChangeRequest,
		};
		await env.proposals.publishChangeRequest({
			projectId,
			notebookId,
			proposalId: initial.proposal_id,
			publisher,
			title: 'Initial update',
			body: '',
		});
		const update = await capture(
			makeFsSandbox({ files: { 'dashboard.py': 'print("second")' } }).instance,
			{ targetProposalId: initial.proposal_id },
		);
		const rootPublicationPath = paths
			.project(projectId)
			.notebook(notebookId)
			.proposal(initial.proposal_id).publication;
		let failRootWrite = true;
		const service = new NotebookProposalService(
			proxyBucket(async (key, value, options) => {
				if (key === rootPublicationPath && options?.onlyIfEtagMatches && failRootWrite) {
					failRootWrite = false;
					throw new Error('temporary root publication failure');
				}
				return env.bucket.put(key, value, options);
			}),
		);

		await expect(
			service.publishChangeRequest({
				projectId,
				notebookId,
				proposalId: update.proposal_id,
				publisher,
				title: 'Second update',
				body: '',
			}),
		).rejects.toThrow('temporary root publication failure');
		expect(
			(await env.proposals.getProposal(projectId, notebookId, update.proposal_id)).publication,
		).toMatchObject({ state: 'published', change_request: { head_commit: 'updated-head' } });

		await expect(
			service.publishChangeRequest({
				projectId,
				notebookId,
				proposalId: update.proposal_id,
				title: 'Ignored on replay',
				body: '',
			}),
		).resolves.toMatchObject({ headCommit: 'updated-head' });
		expect(updateChangeRequest).toHaveBeenCalledOnce();
		expect(
			(await env.proposals.getProposal(projectId, notebookId, initial.proposal_id)).publication,
		).toMatchObject({ state: 'published', change_request: { head_commit: 'updated-head' } });
	});

	it('repairs the shared head when another proposal published between capture and dispatch', async () => {
		const change = (text: string, targetProposalId?: ProposalId) =>
			capture(makeFsSandbox({ files: { 'dashboard.py': text } }).instance, { targetProposalId });
		const root = await change('initial');
		const opened = {
			number: 17,
			url: 'https://github.com/owner/repo/pull/17',
			headBranch: `marimohub/${notebookId}/${root.proposal_id}`,
			headCommit: 'initial',
		};
		const publisher: SourceControlPublisher = {
			provider: 'github',
			openChangeRequest: async () => opened,
			updateChangeRequest: async ({ title }) => ({ ...opened, headCommit: title }),
		};
		const publish = (proposalId: ProposalId, title: string, service = env.proposals) =>
			service.publishChangeRequest({
				projectId,
				notebookId,
				proposalId,
				title,
				body: '',
				publisher,
			});
		await publish(root.proposal_id, 'initial');
		const first = await change('first', root.proposal_id);
		const second = await change('second', root.proposal_id);
		await vi.waitUntil(() => Date.now() > Date.parse(second.created_at));
		await publish(first.proposal_id, 'first');
		const rootKey = paths
			.project(projectId)
			.notebook(notebookId)
			.proposal(root.proposal_id).publication;
		const failing = new NotebookProposalService(
			proxyBucket(async (key, value, options) => {
				if (key === rootKey) throw new Error('root unavailable');
				return env.bucket.put(key, value, options);
			}),
		);
		await expect(publish(second.proposal_id, 'second', failing)).rejects.toThrow(
			'root unavailable',
		);

		expect(await publish(second.proposal_id, 'second')).toMatchObject({ headCommit: 'second' });
		expect(
			(await env.proposals.getProposal(projectId, notebookId, root.proposal_id)).publication,
		).toMatchObject({ change_request: { head_commit: 'second' } });
	});

	it('does not advance the shared head before the update publication is durable', async () => {
		const initial = await capture(
			makeFsSandbox({ files: { 'dashboard.py': 'print("first")' } }).instance,
		);
		const headBranch = `marimohub/${notebookId}/${initial.proposal_id}`;
		const updateChangeRequest = vi.fn(async (input) => ({
			...input.changeRequest,
			headCommit: 'updated-head',
		}));
		const publisher: SourceControlPublisher = {
			provider: 'github',
			openChangeRequest: vi.fn(async () => ({
				number: 17,
				url: 'https://github.com/owner/repo/pull/17',
				headBranch,
				headCommit: 'initial-head',
			})),
			updateChangeRequest,
		};
		await env.proposals.publishChangeRequest({
			projectId,
			notebookId,
			proposalId: initial.proposal_id,
			publisher,
			title: 'Initial update',
			body: '',
		});
		const update = await capture(
			makeFsSandbox({ files: { 'dashboard.py': 'print("second")' } }).instance,
			{ targetProposalId: initial.proposal_id },
		);
		const updatePublicationPath = paths
			.project(projectId)
			.notebook(notebookId)
			.proposal(update.proposal_id).publication;
		let failUpdatePublication = true;
		const service = new NotebookProposalService(
			proxyBucket(async (key, value, options) => {
				if (key === updatePublicationPath && options?.onlyIfEtagMatches && failUpdatePublication) {
					failUpdatePublication = false;
					throw new Error('temporary update publication failure');
				}
				return env.bucket.put(key, value, options);
			}),
		);
		const publishInput = {
			projectId,
			notebookId,
			proposalId: update.proposal_id,
			publisher,
			title: 'Second update',
			body: '',
		};

		await expect(service.publishChangeRequest(publishInput)).rejects.toThrow(
			'temporary update publication failure',
		);
		expect(
			(await env.proposals.getProposal(projectId, notebookId, initial.proposal_id)).publication,
		).toMatchObject({ state: 'published', change_request: { head_commit: 'initial-head' } });

		await expect(service.publishChangeRequest(publishInput)).resolves.toMatchObject({
			headCommit: 'updated-head',
		});
		expect(updateChangeRequest).toHaveBeenCalledTimes(2);
		expect(updateChangeRequest.mock.calls[1]?.[0].changeRequest.headCommit).toBe('initial-head');
		expect(
			(await env.proposals.getProposal(projectId, notebookId, initial.proposal_id)).publication,
		).toMatchObject({ state: 'published', change_request: { head_commit: 'updated-head' } });
	});

	it('advances the shared head with the publication CAS winner during concurrent updates', async () => {
		const initial = await capture(
			makeFsSandbox({ files: { 'dashboard.py': 'print("first")' } }).instance,
		);
		const headBranch = `marimohub/${notebookId}/${initial.proposal_id}`;
		const firstProviderResult = deferred<OpenChangeRequestResult>();
		const secondProviderResult = deferred<OpenChangeRequestResult>();
		const firstProviderCalled = deferred<void>();
		const secondProviderCalled = deferred<void>();
		let providerCalls = 0;
		const updateChangeRequest = vi.fn(() => {
			if (++providerCalls === 1) {
				firstProviderCalled.resolve();
				return firstProviderResult.promise;
			}
			secondProviderCalled.resolve();
			return secondProviderResult.promise;
		});
		const publisher: SourceControlPublisher = {
			provider: 'github',
			openChangeRequest: vi.fn(async () => ({
				number: 17,
				url: 'https://github.com/owner/repo/pull/17',
				headBranch,
				headCommit: 'initial-head',
			})),
			updateChangeRequest,
		};
		await env.proposals.publishChangeRequest({
			projectId,
			notebookId,
			proposalId: initial.proposal_id,
			publisher,
			title: 'Initial update',
			body: '',
		});
		const update = await capture(
			makeFsSandbox({ files: { 'dashboard.py': 'print("second")' } }).instance,
			{ targetProposalId: initial.proposal_id },
		);
		const proposalPaths = paths
			.project(projectId)
			.notebook(notebookId)
			.proposal(update.proposal_id);
		const rootPublicationPath = paths
			.project(projectId)
			.notebook(notebookId)
			.proposal(initial.proposal_id).publication;
		const rootReadBlocked = deferred<void>();
		const releaseRootRead = deferred<void>();
		let updatePublicationStored = false;
		let blockedRootRead = false;
		const service = new NotebookProposalService(
			proxyBucket(
				async (key, value, options) => {
					const stored = await env.bucket.put(key, value, options);
					if (key === proposalPaths.publication && options?.onlyIfEtagMatches) {
						updatePublicationStored = true;
					}
					return stored;
				},
				(key) => env.bucket.delete(key),
				async (key) => {
					if (key === rootPublicationPath && updatePublicationStored && !blockedRootRead) {
						blockedRootRead = true;
						rootReadBlocked.resolve();
						await releaseRootRead.promise;
					}
					return env.bucket.get(key);
				},
			),
		);
		const publishInput = {
			projectId,
			notebookId,
			proposalId: update.proposal_id,
			publisher,
			title: 'Second update',
			body: '',
		};
		const first = service.publishChangeRequest(publishInput);
		// Provider arrival order can differ from publication invocation order.
		await firstProviderCalled.promise;
		const second = service.publishChangeRequest(publishInput);
		await secondProviderCalled.promise;
		expect(updateChangeRequest).toHaveBeenCalledTimes(2);

		firstProviderResult.resolve({
			number: 17,
			url: 'https://github.com/owner/repo/pull/17',
			headBranch,
			headCommit: 'cas-winner-head',
		});
		await rootReadBlocked.promise;
		secondProviderResult.resolve({
			number: 17,
			url: 'https://github.com/owner/repo/pull/17',
			headBranch,
			headCommit: 'racing-local-head',
		});
		const secondResult = await second;
		releaseRootRead.resolve();
		const firstResult = await first;

		expect(firstResult.headCommit).toBe('cas-winner-head');
		expect(secondResult.headCommit).toBe('cas-winner-head');
		expect(
			(await env.proposals.getProposal(projectId, notebookId, initial.proposal_id)).publication,
		).toMatchObject({ state: 'published', change_request: { head_commit: 'cas-winner-head' } });
	});

	it('returns a published update when best-effort target repair cannot read the target', async () => {
		const initial = await capture(
			makeFsSandbox({ files: { 'dashboard.py': 'print("first")' } }).instance,
		);
		const headBranch = `marimohub/${notebookId}/${initial.proposal_id}`;
		const publisher: SourceControlPublisher = {
			provider: 'github',
			openChangeRequest: vi.fn(async () => ({
				number: 17,
				url: 'https://github.com/owner/repo/pull/17',
				headBranch,
				headCommit: 'initial-head',
			})),
			updateChangeRequest: vi.fn(async () => ({
				number: 17,
				url: 'https://github.com/owner/repo/pull/17',
				headBranch,
				headCommit: 'updated-head',
			})),
		};
		await env.proposals.publishChangeRequest({
			projectId,
			notebookId,
			proposalId: initial.proposal_id,
			publisher,
			title: 'Initial update',
			body: '',
		});
		const update = await capture(
			makeFsSandbox({ files: { 'dashboard.py': 'print("second")' } }).instance,
			{ targetProposalId: initial.proposal_id },
		);
		const published = await env.proposals.publishChangeRequest({
			projectId,
			notebookId,
			proposalId: update.proposal_id,
			publisher,
			title: 'Second update',
			body: '',
		});
		const targetMetaPath = paths
			.project(projectId)
			.notebook(notebookId)
			.proposal(initial.proposal_id).meta;
		const replayService = new NotebookProposalService(
			proxyBucket(
				(key, value, options) => env.bucket.put(key, value, options),
				(key) => env.bucket.delete(key),
				async (key) => {
					if (key === targetMetaPath) throw new Error('temporary target read failure');
					return env.bucket.get(key);
				},
			),
		);

		await expect(
			replayService.publishChangeRequest({
				projectId,
				notebookId,
				proposalId: update.proposal_id,
				title: 'Ignored on replay',
				body: '',
			}),
		).resolves.toEqual(published);
	});

	it('rejects a missing update target before calling the provider', async () => {
		const update = await capture(
			makeFsSandbox({ files: { 'dashboard.py': 'print("second")' } }).instance,
			{ targetProposalId: createProposalId() },
		);
		const publisher: SourceControlPublisher = {
			provider: 'github',
			openChangeRequest: vi.fn(),
			updateChangeRequest: vi.fn(),
		};

		await expect(
			env.proposals.publishChangeRequest({
				projectId,
				notebookId,
				proposalId: update.proposal_id,
				publisher,
				title: 'Update',
				body: '',
			}),
		).rejects.toThrow('not found');
		expect(publisher.openChangeRequest).not.toHaveBeenCalled();
		expect(publisher.updateChangeRequest).not.toHaveBeenCalled();
	});

	it('rejects an update captured from a different session than its target', async () => {
		const initial = await capture(
			makeFsSandbox({ files: { 'dashboard.py': 'print("first")' } }).instance,
		);
		const headBranch = `marimohub/${notebookId}/${initial.proposal_id}`;
		const updateChangeRequest = vi.fn<NonNullable<SourceControlPublisher['updateChangeRequest']>>();
		const publisher: SourceControlPublisher = {
			provider: 'github',
			openChangeRequest: vi.fn(async () => ({
				number: 17,
				url: 'https://github.com/owner/repo/pull/17',
				headBranch,
				headCommit: 'initial-head',
			})),
			updateChangeRequest,
		};
		await env.proposals.publishChangeRequest({
			projectId,
			notebookId,
			proposalId: initial.proposal_id,
			publisher,
			title: 'Initial update',
			body: '',
		});
		const otherSession = makeSession({
			project_id: projectId,
			notebook_id: notebookId,
			source_version_id: versionId,
		});
		const update = await capture(
			makeFsSandbox({ files: { 'dashboard.py': 'print("second")' } }).instance,
			{ session: otherSession, targetProposalId: initial.proposal_id },
		);

		await expect(
			env.proposals.publishChangeRequest({
				projectId,
				notebookId,
				proposalId: update.proposal_id,
				publisher,
				title: 'Second update',
				body: '',
			}),
		).rejects.toThrow('target proposal belongs to a different change request');
		expect(updateChangeRequest).not.toHaveBeenCalled();
	});

	it.each([
		['another project', () => ({ project_id: createProjectId() })],
		['another notebook', () => ({ notebook_id: createNotebookId() })],
		['a stopped session', () => ({ status: 'terminated' as const })],
		['an app session', () => ({ mode: 'app' as const })],
		['an ephemeral session', () => ({ ephemeral: true })],
	])('rejects %s before inspecting the sandbox', async (_label, sessionOverrides) => {
		const { instance, calls } = makeFsSandbox({ files: { 'dashboard.py': 'changed' } });
		await expect(
			capture(instance, { session: { ...session, ...sessionOverrides() } }),
		).rejects.toThrow('running persistent editor session');
		expect(calls.readFile).toHaveLength(0);
	});

	it('rejects a session without a source version', async () => {
		const { instance, calls } = makeFsSandbox({ files: { 'dashboard.py': 'changed' } });
		await expect(
			capture(instance, { session: { ...session, source_version_id: undefined } }),
		).rejects.toThrow('no synced source revision');
		expect(calls.readFile).toHaveLength(0);
	});

	it('rejects a source version that does not exist', async () => {
		const { instance, calls } = makeFsSandbox({ files: { 'dashboard.py': 'changed' } });
		await expect(
			capture(instance, {
				session: { ...session, source_version_id: createVersionId() },
			}),
		).rejects.toThrow('not found');
		expect(calls.readFile).toHaveLength(0);
	});

	it('maps a sandbox listing failure to an internal error', async () => {
		const { instance } = makeFsSandbox({ files: { 'dashboard.py': 'changed' } });
		const sandbox = { ...instance, listFiles: async () => listFilesFailure('BACKEND_ERROR') };
		await expect(capture(sandbox)).rejects.toThrow('Entry notebook inspection invariant failed');
	});

	it('maps a missing entry notebook to an internal error', async () => {
		const { instance } = makeFsSandbox({ files: { 'other.py': 'changed' } });
		await expect(capture(instance)).rejects.toThrow('Entry notebook inspection invariant failed');
	});

	it.each([-1, Number.NaN, Number.POSITIVE_INFINITY, 1.5])(
		'rejects invalid listed file size %s',
		async (size) => {
			const { instance, calls } = makeFsSandbox({
				files: { 'dashboard.py': 'changed' },
				sizes: { 'dashboard.py': size },
			});
			await expect(capture(instance)).rejects.toThrow('Entry notebook inspection invariant failed');
			expect(calls.readFile).toHaveLength(0);
		},
	);

	it('rejects an oversized listing without buffering the file', async () => {
		const { instance, calls } = makeFsSandbox({
			files: { 'dashboard.py': 'changed' },
			sizes: { 'dashboard.py': MAX_REQUEST_BYTES + 1 },
		});
		await expect(capture(instance)).rejects.toThrow('exceeds');
		expect(calls.readFile).toHaveLength(0);
	});

	it('maps a sandbox read failure to an internal error', async () => {
		const { instance } = makeFsSandbox({ files: { 'dashboard.py': 'changed' } });
		const sandbox = { ...instance, readFile: async () => readFileFailure('BACKEND_ERROR') };
		await expect(capture(sandbox)).rejects.toThrow('Entry notebook inspection invariant failed');
	});

	it.each([
		['an unknown encoding', { content: 'changed', encoding: 'utf-16' }],
		['invalid base64', { content: '%not-base64%', encoding: 'base64' }],
	])('rejects %s returned by the sandbox', async (_label, readResult) => {
		const { instance } = makeFsSandbox({ files: { 'dashboard.py': 'changed' } });
		const sandbox: SandboxInstance = {
			...instance,
			readFile: async () =>
				({ success: true, ...readResult }) as Awaited<ReturnType<SandboxInstance['readFile']>>,
		};
		await expect(capture(sandbox)).rejects.toThrow('Entry notebook inspection invariant failed');
	});

	it('returns an existing proposal without touching the sandbox', async () => {
		const proposalId = createProposalId();
		const { instance } = makeFsSandbox({ files: { 'dashboard.py': 'changed' } });
		const first = await capture(instance, { proposalId });
		const unreachable: SandboxInstance = {
			...instance,
			listFiles: async () => {
				throw new Error('must not list');
			},
		};
		await expect(capture(unreachable, { proposalId })).resolves.toEqual(first);
	});

	it('concurrent first-use captures reuse immutable objects without cleanup', async () => {
		const proposalId = createProposalId();
		const puts: { key: string; options?: BucketPutOptions }[] = [];
		const deleteObject = vi.fn<Bucket['delete']>((key) => env.bucket.delete(key));
		const histogram = vi.fn<NonNullable<Metrics['histogram']>>();
		const metrics: Metrics = {
			increment: vi.fn(),
			gauge: vi.fn(),
			histogram,
		};
		const bucket = proxyBucket(async (key, value, options) => {
			puts.push({ key, options });
			return env.bucket.put(key, value, options);
		}, deleteObject);
		const service = new NotebookProposalService(bucket, metrics);
		const first = makeFsSandbox({ files: { 'dashboard.py': 'concurrent change' } }).instance;
		const second = makeFsSandbox({ files: { 'dashboard.py': 'concurrent change' } }).instance;

		const [left, right] = await Promise.all([
			captureWithOutcome(service, first, proposalId),
			captureWithOutcome(service, second, proposalId),
		]);

		expect(right.proposal).toEqual(left.proposal);
		expect([left.created, right.created]).toEqual(expect.arrayContaining([false, true]));
		const changeRequestMetrics = vi
			.mocked(metrics.increment)
			.mock.calls.filter(([name]) => name.startsWith('change_requests.'));
		expect(changeRequestMetrics).toEqual(
			expect.arrayContaining([
				['change_requests.captured', 1, { provider: 'github' }],
				['change_requests.reused', 1, { provider: 'github', state: 'pending' }],
			]),
		);
		expect(changeRequestMetrics).toHaveLength(2);
		expect(histogram).toHaveBeenCalledExactlyOnceWith(
			'change_requests.capture_size_bytes',
			expect.any(Number),
			{ provider: 'github' },
		);
		expect(puts.filter(({ key }) => key.includes(`/proposals/${proposalId}/`))).not.toHaveLength(0);
		expect(
			puts
				.filter(({ key }) => key.includes(`/proposals/${proposalId}/`))
				.every(({ options }) => options?.onlyIfNotExists === true),
		).toBe(true);
		const markerPuts = puts.filter(
			({ key }) => key === paths.proposalPayloadMarker(projectId, notebookId, proposalId),
		);
		expect(markerPuts).not.toHaveLength(0);
		expect(markerPuts.every(({ options }) => options?.onlyIfNotExists === true)).toBe(true);
		expect(deleteObject).not.toHaveBeenCalled();
	});

	it('never resets a publication completed during a capture retry', async () => {
		const proposalId = createProposalId();
		const sandbox = makeFsSandbox({ files: { 'dashboard.py': 'published change' } }).instance;
		const proposal = await capture(sandbox, { proposalId });
		const openChangeRequest = vi.fn(async () => ({
			number: 17,
			url: 'https://github.com/owner/repo/pull/17',
			headBranch: `marimohub/${notebookId}/${proposalId}`,
			headCommit: 'published-head',
		}));
		await env.proposals.publishChangeRequest({
			projectId,
			notebookId,
			proposalId,
			publisher: { provider: 'github', openChangeRequest },
			title: 'Update',
			body: '',
		});

		const publicationPath = paths
			.project(projectId)
			.notebook(notebookId)
			.proposal(proposalId).publication;
		let hidePublishedStateOnce = true;
		const bucket = proxyBucket(
			(key, value, options) => env.bucket.put(key, value, options),
			(key) => env.bucket.delete(key),
			async (key) => {
				if (key === publicationPath && hidePublishedStateOnce) {
					hidePublishedStateOnce = false;
					return null;
				}
				return env.bucket.get(key);
			},
		);

		await expect(
			captureWithOutcome(new NotebookProposalService(bucket), sandbox, proposalId),
		).resolves.toEqual({ proposal, created: false, publicationState: 'published' });
		expect(
			(await env.proposals.getProposal(projectId, notebookId, proposalId)).publication,
		).toMatchObject({ state: 'published', change_request: { head_commit: 'published-head' } });
		expect(openChangeRequest).toHaveBeenCalledOnce();
	});

	it('repairs an interrupted capture without deleting its immutable manifest', async () => {
		const proposalId = createProposalId();
		const proposalPaths = paths.project(projectId).notebook(notebookId).proposal(proposalId);
		let failContentWrite = true;
		const deleteObject = vi.fn<Bucket['delete']>((key) => env.bucket.delete(key));
		const bucket = proxyBucket(async (key, value, options) => {
			if (key === proposalPaths.change(0) && failContentWrite) {
				failContentWrite = false;
				throw new Error('temporary storage failure');
			}
			return env.bucket.put(key, value, options);
		}, deleteObject);
		const service = new NotebookProposalService(bucket);
		const sandbox = makeFsSandbox({ files: { 'dashboard.py': 'repairable change' } }).instance;

		await expect(captureWith(service, sandbox, proposalId)).rejects.toThrow(
			'temporary storage failure',
		);
		expect(await env.bucket.head(proposalPaths.meta)).not.toBeNull();
		expect(await env.bucket.head(proposalPaths.publication)).toBeNull();
		expect(deleteObject).not.toHaveBeenCalled();

		await expect(captureWith(service, sandbox, proposalId)).resolves.toMatchObject({
			proposal_id: proposalId,
		});
		expect(await env.bucket.head(proposalPaths.change(0))).not.toBeNull();
		expect(await env.bucket.head(proposalPaths.publication)).not.toBeNull();
	});

	it('repairs a partially written multi-file capture by content hash', async () => {
		const proposalId = createProposalId();
		const proposalPaths = paths.project(projectId).notebook(notebookId).proposal(proposalId);
		let failSecondContentWrite = true;
		const deleteObject = vi.fn<Bucket['delete']>((key) => env.bucket.delete(key));
		const bucket = proxyBucket(async (key, value, options) => {
			if (key === proposalPaths.change(1) && failSecondContentWrite) {
				failSecondContentWrite = false;
				throw new Error('temporary second-file failure');
			}
			return env.bucket.put(key, value, options);
		}, deleteObject);
		const service = new NotebookProposalService(bucket);
		const sandbox = makeGitWorkingTreeSandbox({
			files: { 'first.txt': 'first', 'second.txt': 'second' },
			untracked: ['first.txt', 'second.txt'],
		}).instance;

		await expect(captureWith(service, sandbox, proposalId)).rejects.toThrow(
			'temporary second-file failure',
		);
		await expect(captureWith(service, sandbox, proposalId)).resolves.toMatchObject({
			proposal_id: proposalId,
			changes: [
				expect.objectContaining({ path: 'first.txt' }),
				expect.objectContaining({ path: 'second.txt' }),
			],
		});
		expect(await (await env.bucket.get(proposalPaths.change(0)))?.text()).toBe('first');
		expect(await (await env.bucket.get(proposalPaths.change(1)))?.text()).toBe('second');
		expect(deleteObject).not.toHaveBeenCalled();
	});

	it('does not overwrite an interrupted capture with different session content', async () => {
		const proposalId = createProposalId();
		const proposalPaths = paths.project(projectId).notebook(notebookId).proposal(proposalId);
		let failContentWrite = true;
		const bucket = proxyBucket(async (key, value, options) => {
			if (key === proposalPaths.change(0) && failContentWrite) {
				failContentWrite = false;
				throw new Error('temporary storage failure');
			}
			return env.bucket.put(key, value, options);
		});
		const service = new NotebookProposalService(bucket);
		const original = makeFsSandbox({ files: { 'dashboard.py': 'first change' } }).instance;
		const different = makeFsSandbox({ files: { 'dashboard.py': 'second change' } }).instance;

		await expect(captureWith(service, original, proposalId)).rejects.toThrow();
		const manifestBefore = await (await env.bucket.get(proposalPaths.meta))?.text();
		await expect(captureWith(service, different, proposalId)).rejects.toThrow(
			'already capturing different workspace content',
		);
		expect(await (await env.bucket.get(proposalPaths.meta))?.text()).toBe(manifestBefore);
		expect(await env.bucket.head(proposalPaths.change(0))).toBeNull();
		expect(await env.bucket.head(proposalPaths.publication)).toBeNull();
	});

	it('rejects reuse of a proposal id by another author', async () => {
		const proposalId = createProposalId();
		const { instance } = makeFsSandbox({ files: { 'dashboard.py': 'changed' } });
		await capture(instance, { proposalId });
		await expect(capture(instance, { proposalId, author: uid('another-author') })).rejects.toThrow(
			'different proposal',
		);
	});

	it('rejects reuse of a proposal id for another source revision', async () => {
		const proposalId = createProposalId();
		const { instance } = makeFsSandbox({ files: { 'dashboard.py': 'changed' } });
		await capture(instance, { proposalId });
		await expect(
			capture(instance, {
				proposalId,
				session: { ...session, source_version_id: createVersionId() },
			}),
		).rejects.toThrow('different source revision');
	});

	it('reports a missing proposal consistently', async () => {
		await expect(
			env.proposals.getProposal(projectId, notebookId, createProposalId()),
		).rejects.toThrow('not found');
	});

	it('reuses only proposals whose captured payload is complete', async () => {
		const proposalId = createProposalId();
		const { instance } = makeFsSandbox({ files: { 'dashboard.py': 'changed' } });
		const proposal = await capture(instance, { proposalId });
		const changePath = paths.project(projectId).notebook(notebookId).proposal(proposalId).change(0);

		const reusable = await env.proposals.getReusableProposal(projectId, notebookId, proposalId);
		expect(reusable?.proposal).toEqual(proposal);
		expect(reusable?.publication.state).toBe('pending');
		await env.bucket.delete(changePath);
		await expect(
			env.proposals.getReusableProposal(projectId, notebookId, proposalId),
		).resolves.toBeUndefined();
	});

	it('records one reuse when an incomplete proposal payload is repaired', async () => {
		const metrics: Metrics = {
			increment: vi.fn(),
			gauge: vi.fn(),
			histogram: vi.fn(),
		};
		const service = new NotebookProposalService(env.bucket, metrics);
		const proposalId = createProposalId();
		const sandbox = makeFsSandbox({ files: { 'dashboard.py': 'changed' } }).instance;
		const first = await captureWithOutcome(service, sandbox, proposalId);
		const changePath = paths.project(projectId).notebook(notebookId).proposal(proposalId).change(0);
		vi.mocked(metrics.increment).mockClear();
		await env.bucket.delete(changePath);

		await expect(
			service.getReusableProposal(projectId, notebookId, proposalId),
		).resolves.toBeUndefined();
		expect(metrics.increment).not.toHaveBeenCalledWith(
			'change_requests.reused',
			expect.anything(),
			expect.anything(),
		);
		await expect(captureWithOutcome(service, sandbox, proposalId)).resolves.toMatchObject({
			proposal: { proposal_id: first.proposal.proposal_id },
			created: false,
			publicationState: 'pending',
		});

		const reuseMetrics = vi
			.mocked(metrics.increment)
			.mock.calls.filter(([name]) => name === 'change_requests.reused');
		expect(reuseMetrics).toEqual([
			['change_requests.reused', 1, { provider: 'github', state: 'pending' }],
		]);
	});

	it('resolves repository coordinates for a version written before git_source was stored', async () => {
		const versionPath = paths.project(projectId).notebook(notebookId).version(versionId).meta;
		const object = await env.bucket.get(versionPath);
		if (!object) throw new Error('expected version');
		const { git_source: _gitSource, ...legacyVersion } = await object
			.json()
			.then(z.record(z.string(), z.unknown()).parse);
		await env.bucket.put(versionPath, JSON.stringify(legacyVersion));
		const legacySource = {
			provider: 'github',
			repo: 'owner/repo',
			branch: 'main',
			root_path: 'apps',
			entry_notebook: 'dashboard.py',
			commit: 'abc123',
		};

		await expect(
			env.proposals.resolveSourceRevision(projectId, notebookId, versionId, legacySource),
		).resolves.toEqual(legacySource);
	});

	it('explains how to recover when a legacy version has no repository provenance', async () => {
		const versionPath = paths.project(projectId).notebook(notebookId).version(versionId).meta;
		const object = await env.bucket.get(versionPath);
		if (!object) throw new Error('expected version');
		const { git_source: _gitSource, ...legacyVersion } = await object
			.json()
			.then(z.record(z.string(), z.unknown()).parse);
		await env.bucket.put(versionPath, JSON.stringify(legacyVersion));

		await expect(
			env.proposals.resolveSourceRevision(projectId, notebookId, versionId),
		).rejects.toThrow('restart from the latest synced version');
	});

	it('rejects legacy repository coordinates for a different commit', async () => {
		const versionPath = paths.project(projectId).notebook(notebookId).version(versionId).meta;
		const object = await env.bucket.get(versionPath);
		if (!object) throw new Error('expected version');
		const { git_source: _gitSource, ...legacyVersion } = await object
			.json()
			.then(z.record(z.string(), z.unknown()).parse);
		await env.bucket.put(versionPath, JSON.stringify(legacyVersion));

		await expect(
			env.proposals.resolveSourceRevision(projectId, notebookId, versionId, {
				provider: 'github',
				repo: 'owner/repo',
				branch: 'main',
				root_path: 'apps',
				entry_notebook: 'dashboard.py',
				commit: 'different-commit',
			}),
		).rejects.toThrow('missing repository coordinates');
	});

	it('rejects outbound publishing when the synced repository provider is unknown', async () => {
		const versionPath = paths.project(projectId).notebook(notebookId).version(versionId).meta;
		const object = await env.bucket.get(versionPath);
		if (!object) throw new Error('expected version');
		const version = await object.json().then(z.record(z.string(), z.unknown()).parse);
		version.git_source = {
			provider: null,
			repo: 'https://code.example.org/team/repo',
			branch: 'main',
			root_path: 'apps',
			entry_notebook: 'dashboard.py',
			commit: 'abc123',
		};
		await env.bucket.put(versionPath, JSON.stringify(version));
		const { instance, calls } = makeFsSandbox({ files: { 'dashboard.py': 'changed' } });

		await expect(capture(instance)).rejects.toThrow('no recognized source-control provider');
		expect(calls.readFile).toHaveLength(0);
	});

	it('rejects a publisher for a different provider before reading change bytes', async () => {
		const { instance } = makeFsSandbox({ files: { 'dashboard.py': 'changed' } });
		const proposal = await capture(instance);
		const publisher: SourceControlPublisher = {
			provider: 'gitlab',
			openChangeRequest: vi.fn(),
		};
		await expect(
			env.proposals.publishChangeRequest({
				projectId,
				notebookId,
				proposalId: proposal.proposal_id,
				publisher,
				title: 'Update',
				body: '',
			}),
		).rejects.toThrow('No publisher');
		expect(publisher.openChangeRequest).not.toHaveBeenCalled();
	});

	it('does not call the provider when proposal content is missing', async () => {
		const { instance } = makeFsSandbox({ files: { 'dashboard.py': 'changed' } });
		const proposal = await capture(instance);
		await env.bucket.delete(
			paths.project(projectId).notebook(notebookId).proposal(proposal.proposal_id).change(0),
		);
		const openChangeRequest = vi.fn<SourceControlPublisher['openChangeRequest']>();
		await expect(
			env.proposals.publishChangeRequest({
				projectId,
				notebookId,
				proposalId: proposal.proposal_id,
				publisher: { provider: 'github', openChangeRequest },
				title: 'Update',
				body: '',
			}),
		).rejects.toThrow('change 0 not found');
		expect(openChangeRequest).not.toHaveBeenCalled();

		await expect(capture(instance, { proposalId: proposal.proposal_id })).resolves.toEqual(
			proposal,
		);
		expect(
			await env.bucket.head(
				paths.project(projectId).notebook(notebookId).proposal(proposal.proposal_id).change(0),
			),
		).not.toBeNull();
	});

	it('retains a synced source revision referenced by a persistent session', async () => {
		const liveSession = await env.sessions.createSession({
			project_id: projectId,
			notebook_id: notebookId,
			user_id: ACTOR,
			source_version_id: versionId,
		});
		for (let i = 0; i <= MAX_VERSIONS; i++) {
			await env.notebooks.synced.sync(projectId, notebookId, {
				repo: 'owner/repo',
				branch: 'main',
				root_path: 'apps',
				commit: `later-${i}`,
				files: [{ path: 'dashboard.py', bytes: encode(`print(${i})`) }],
			});
		}

		await expect(
			env.proposals.resolveSourceRevision(projectId, notebookId, versionId),
		).resolves.toMatchObject({ commit: 'abc123', provider: 'github' });
		await env.sessions.markFailed(projectId, liveSession.session_id);
		await env.notebooks.synced.sync(projectId, notebookId, {
			repo: 'owner/repo',
			branch: 'main',
			root_path: 'apps',
			commit: 'after-session',
			files: [{ path: 'dashboard.py', bytes: encode('print("done")') }],
		});
		await expect(
			env.proposals.resolveSourceRevision(projectId, notebookId, versionId),
		).rejects.toThrow('not found');
	});

	it('does not publish corrupted proposal content', async () => {
		const { instance } = makeFsSandbox({ files: { 'dashboard.py': 'changed' } });
		const proposal = await capture(instance);
		await env.bucket.put(
			paths.project(projectId).notebook(notebookId).proposal(proposal.proposal_id).change(0),
			'corrupted',
		);
		const openChangeRequest = vi.fn<SourceControlPublisher['openChangeRequest']>();
		await expect(
			env.proposals.publishChangeRequest({
				projectId,
				notebookId,
				proposalId: proposal.proposal_id,
				publisher: { provider: 'github', openChangeRequest },
				title: 'Update',
				body: '',
			}),
		).rejects.toThrow('integrity check');
		expect(openChangeRequest).not.toHaveBeenCalled();
	});

	it.each([
		['a non-positive number', { number: 0 }],
		['an insecure URL', { url: 'http://github.com/owner/repo/pull/1' }],
		['an empty commit', { headCommit: '' }],
		['a different branch', { headBranch: 'someone/else' }],
	])('does not persist %s returned by a provider', async (_label, invalid) => {
		const { instance } = makeFsSandbox({ files: { 'dashboard.py': 'changed' } });
		const proposal = await capture(instance);
		const expectedBranch = `marimohub/${notebookId}/${proposal.proposal_id}`;
		const result = {
			number: 1,
			url: 'https://github.com/owner/repo/pull/1',
			headBranch: expectedBranch,
			headCommit: 'head-sha',
			...invalid,
		} as OpenChangeRequestResult;
		await expect(
			env.proposals.publishChangeRequest({
				projectId,
				notebookId,
				proposalId: proposal.proposal_id,
				publisher: { provider: 'github', openChangeRequest: async () => result },
				title: 'Update',
				body: '',
			}),
		).rejects.toThrow('invalid change request');
		expect(
			(await env.proposals.getProposal(projectId, notebookId, proposal.proposal_id)).publication,
		).toMatchObject({ state: 'pending' });
	});

	it('records an invalid provider result as a pull-request failure', async () => {
		const histogram = vi.fn<NonNullable<Metrics['histogram']>>();
		const metrics: Metrics = {
			increment: vi.fn(),
			gauge: vi.fn(),
			histogram,
		};
		const service = new NotebookProposalService(env.bucket, metrics);
		const proposal = await captureWith(
			service,
			makeFsSandbox({ files: { 'dashboard.py': 'changed' } }).instance,
			createProposalId(),
		);
		const failure = await service
			.publishChangeRequest({
				projectId,
				notebookId,
				proposalId: proposal.proposal_id,
				publisher: {
					provider: 'github',
					openChangeRequest: async (input) => ({
						number: 0,
						url: 'https://github.com/owner/repo/pull/1',
						headBranch: input.headBranch,
						headCommit: 'head-sha',
					}),
				},
				title: 'Update',
				body: '',
			})
			.catch((error: unknown) => error);

		expect(failure).toBeInstanceOf(UnavailableError);
		expect(sourceControlPublishFailure(failure)).toEqual({
			provider: 'github',
			stage: 'pr',
		});
		expect(metrics.increment).toHaveBeenCalledWith('change_requests.failed', 1, {
			provider: 'github',
			stage: 'pr',
		});
		expect(histogram).toHaveBeenCalledWith(
			'change_requests.publish_latency_ms',
			expect.any(Number),
			{ provider: 'github', stage: 'pr', outcome: 'failure' },
		);
	});

	it('leaves the proposal pending when the provider is unavailable', async () => {
		const { instance } = makeFsSandbox({ files: { 'dashboard.py': 'changed' } });
		const proposal = await capture(instance);
		await expect(
			env.proposals.publishChangeRequest({
				projectId,
				notebookId,
				proposalId: proposal.proposal_id,
				publisher: {
					provider: 'github',
					openChangeRequest: async () => {
						throw new Error('provider secret');
					},
				},
				title: 'Update',
				body: '',
			}),
		).rejects.toThrow('provider secret');
		expect(
			(await env.proposals.getProposal(projectId, notebookId, proposal.proposal_id)).publication,
		).toMatchObject({ state: 'pending' });
	});

	it('prunes expired change bytes but retains proposal audit metadata', async () => {
		const proposalId = createProposalId();
		const { instance } = makeFsSandbox({ files: { 'dashboard.py': 'retained metadata' } });
		const proposal = await capture(instance, { proposalId });
		const proposalPaths = paths.project(projectId).notebook(notebookId).proposal(proposalId);
		const markerPath = paths.proposalPayloadMarker(projectId, notebookId, proposalId);
		const expiresAt = Date.parse(proposal.created_at) + DEFAULT_PROPOSAL_PAYLOAD_RETENTION_MS;
		const sweepAt = expiresAt + DEFAULT_PROPOSAL_PAYLOAD_SWEEP_GRACE_MS;

		expect(await env.proposals.pruneExpiredPayloads({ nowMs: sweepAt - 1 })).toBe(0);
		expect(await env.bucket.head(proposalPaths.change(0))).not.toBeNull();

		const originalList = env.bucket.list.bind(env.bucket);
		env.bucket.list = (options) => originalList({ ...options, limit: 1 });
		try {
			expect(await env.proposals.pruneExpiredPayloads({ nowMs: sweepAt })).toBe(1);
		} finally {
			env.bucket.list = originalList;
		}
		expect(await env.bucket.head(proposalPaths.change(0))).toBeNull();
		expect(await env.bucket.head(markerPath)).toBeNull();
		expect(await env.bucket.head(proposalPaths.meta)).not.toBeNull();
		expect(await env.bucket.head(proposalPaths.publication)).not.toBeNull();
	});

	it('prunes every retained payload in a multi-file proposal', async () => {
		const proposalId = createProposalId();
		const proposal = await capture(
			makeGitWorkingTreeSandbox({
				files: { 'first.txt': 'first', 'second.txt': 'second' },
				untracked: ['first.txt', 'second.txt'],
			}).instance,
			{ proposalId },
		);
		const proposalPaths = paths.project(projectId).notebook(notebookId).proposal(proposalId);
		const markerPath = paths.proposalPayloadMarker(projectId, notebookId, proposalId);
		const sweepAt =
			Date.parse(proposal.created_at) +
			DEFAULT_PROPOSAL_PAYLOAD_RETENTION_MS +
			DEFAULT_PROPOSAL_PAYLOAD_SWEEP_GRACE_MS;

		expect(await env.proposals.pruneExpiredPayloads({ nowMs: sweepAt })).toBe(1);
		expect(await env.bucket.head(proposalPaths.change(0))).toBeNull();
		expect(await env.bucket.head(proposalPaths.change(1))).toBeNull();
		expect(await env.bucket.head(markerPath)).toBeNull();
	});

	it('skips malformed retention markers without blocking valid payload pruning', async () => {
		const proposalId = createProposalId();
		const { instance } = makeFsSandbox({ files: { 'dashboard.py': 'expires' } });
		const proposal = await capture(instance, { proposalId });
		const invalidMarker = `${paths.proposalPayloadMarkersPrefix}invalid.json`;
		await env.bucket.put(invalidMarker, '{not json');

		const now =
			Date.parse(proposal.created_at) +
			DEFAULT_PROPOSAL_PAYLOAD_RETENTION_MS +
			DEFAULT_PROPOSAL_PAYLOAD_SWEEP_GRACE_MS;
		expect(await env.proposals.pruneExpiredPayloads({ nowMs: now })).toBe(1);
		expect(await env.bucket.head(invalidMarker)).not.toBeNull();
	});

	it('keeps the retention marker when deleting proposal content fails', async () => {
		const proposalId = createProposalId();
		const { instance } = makeFsSandbox({ files: { 'dashboard.py': 'retry cleanup' } });
		const proposal = await capture(instance, { proposalId });
		const proposalPaths = paths.project(projectId).notebook(notebookId).proposal(proposalId);
		const markerPath = paths.proposalPayloadMarker(projectId, notebookId, proposalId);
		const bucket = proxyBucket(
			(key, value, options) => env.bucket.put(key, value, options),
			async (key) => {
				if (
					(typeof key === 'string' && key === proposalPaths.change(0)) ||
					(Array.isArray(key) && key.includes(proposalPaths.change(0)))
				) {
					throw new Error('temporary delete failure');
				}
				return env.bucket.delete(key);
			},
		);
		const service = new NotebookProposalService(bucket);
		const now =
			Date.parse(proposal.created_at) +
			DEFAULT_PROPOSAL_PAYLOAD_RETENTION_MS +
			DEFAULT_PROPOSAL_PAYLOAD_SWEEP_GRACE_MS;

		expect(await service.pruneExpiredPayloads({ nowMs: now })).toBe(0);
		expect(await env.bucket.head(proposalPaths.change(0))).not.toBeNull();
		expect(await env.bucket.head(markerPath)).not.toBeNull();
	});

	it('rejects expired proposal payloads before inspecting the sandbox or calling a provider', async () => {
		const proposalId = createProposalId();
		const { instance } = makeFsSandbox({ files: { 'dashboard.py': 'expires' } });
		const proposal = await capture(instance, { proposalId });
		vi.useFakeTimers();
		vi.setSystemTime(Date.parse(proposal.created_at) + DEFAULT_PROPOSAL_PAYLOAD_RETENTION_MS);
		try {
			await expect(
				env.proposals.getReusableProposal(projectId, notebookId, proposalId),
			).rejects.toMatchObject({
				code: 'PROPOSAL_RETRY_REQUIRED',
				message: expect.stringContaining('retry with a new idempotency key'),
			});
			const unreachable = makeFsSandbox({ files: { 'dashboard.py': 'unused' } });
			await expect(capture(unreachable.instance, { proposalId })).rejects.toMatchObject({
				code: 'PROPOSAL_RETRY_REQUIRED',
				message: expect.stringContaining('retry with a new idempotency key'),
			});
			expect(unreachable.calls.readFile).toHaveLength(0);

			const openChangeRequest = vi.fn<SourceControlPublisher['openChangeRequest']>();
			await expect(
				env.proposals.publishChangeRequest({
					projectId,
					notebookId,
					proposalId,
					publisher: { provider: 'github', openChangeRequest },
					title: 'Update',
					body: '',
				}),
			).rejects.toMatchObject({
				code: 'PROPOSAL_RETRY_REQUIRED',
				message: expect.stringContaining('payload expired'),
			});
			expect(openChangeRequest).not.toHaveBeenCalled();
		} finally {
			vi.useRealTimers();
		}
	});

	it('rejects a non-finite maintenance clock without scanning storage', async () => {
		const list = vi.spyOn(env.bucket, 'list');
		await expect(env.proposals.pruneExpiredPayloads({ nowMs: Number.NaN })).rejects.toThrow(
			'nowMs must be finite',
		);
		expect(list).not.toHaveBeenCalled();
	});
});
