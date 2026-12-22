import { useState } from 'react';
import { Link } from 'react-router-dom';
import { useQueryClient } from '@tanstack/react-query';
import { CHAT_LIMITS } from '@marimo-hub/core/chat/limits';
import { gitHubRepository, GITHUB_ORIGIN, withinRepositoryDepth } from '@marimo-hub/core/git-repo';
import {
	ArrowLeft,
	ChevronRight,
	File,
	Folder,
	GitBranch,
	GitCommitHorizontal,
	LockKeyhole,
	X,
} from 'lucide-react';
import { Button, DialogModal, TextField } from '@/components/ui';
import { useGitHubAccount } from '@/api/githubAccount';
import { browseRepository } from '@/api/conversations';
import type { AddRepository } from '@/api/conversations';

type Result = Awaited<ReturnType<typeof browseRepository>> & { page: number };
type Selection = Parameters<typeof browseRepository>[1]['selection'];

export function RepositoryPicker({
	pid,
	busy,
	onAdd,
	onClose,
}: {
	pid: string;
	busy: boolean;
	onAdd: (pin: AddRepository) => Promise<void>;
	onClose: () => void;
}) {
	const account = useGitHubAccount();
	const [repo, setRepo] = useState('');
	const [revision, setRevision] = useState('');
	const [result, setResult] = useState<Result>();

	const [paths, setPaths] = useState<AddRepository['paths']>([]);
	const [error, setError] = useState('');
	const [saving, setSaving] = useState(false);
	const directory = result && 'entries' in result ? result : undefined;
	const branches = result && 'branches' in result ? result : undefined;
	const client = useQueryClient();
	const [loading, setLoading] = useState(false);
	const disabled = busy || saving || loading;
	const browse = async (selection: Selection) => {
		const repository = result?.repository ?? repo.trim();
		setLoading(true);
		setError('');
		try {
			const data = await client.fetchQuery({
				queryKey: ['chat-repository', pid, repository, selection],
				gcTime: 0,
				staleTime: 0,
				retry: false,
				queryFn: ({ signal }) => browseRepository(pid, { repository, selection }, signal),
			});
			setResult({ ...data, page: selection.page ?? 1 });
			if ('branches' in data) setPaths([]);
		} catch {
			setError(
				'Could not open this location. Check the repository, revision and your GitHub access.',
			);
		}
		setLoading(false);
	};
	const open = (path: string, page = 1) => {
		if (directory) void browse({ operation: 'directory', commit: directory.commit, path, page });
		else void browse({ operation: 'branches', page });
	};
	const selectRevision = (ref: string) =>
		void browse(
			/^[a-f0-9]{40}$/i.test(ref)
				? { operation: 'directory', commit: ref.toLowerCase(), path: '', page: 1 }
				: { operation: 'directory', branch: ref, path: '', page: 1 },
		);
	const togglePath = (path: string, type: 'file' | 'directory') => {
		if (!directory) return;
		const remaining = paths.filter((item) => item.path !== path);
		setPaths(
			remaining.length < paths.length
				? remaining
				: [...paths, { path, type, page: directory.page }],
		);
	};
	const attach = async () => {
		if (!directory || disabled) return;
		setSaving(true);
		try {
			await onAdd({ repository: directory.repository, ref: directory.commit, paths });
			onClose();
		} catch {
			setError('Could not pin this repository. Check your GitHub access and try again.');
			setSaving(false);
		}
	};
	const connected = account.data?.enabled && account.data.account?.connected;
	return (
		<DialogModal
			isOpen
			isDismissable={!saving}
			title="GitHub repository"
			width="lg"
			onClose={onClose}
			contentClassName="space-y-4 text-sm"
		>
			{account.isPending ? (
				<output>Checking GitHub connection…</output>
			) : !connected ? (
				<p>
					{account.isError ? (
						'Could not check your GitHub account.'
					) : !account.data?.enabled ? (
						'Personal GitHub connections are disabled on this deployment.'
					) : (
						<Link to="/account/github" className="underline">
							Connect your GitHub account
						</Link>
					)}
				</p>
			) : (
				<>
					<div className="flex items-center gap-2 text-xs text-muted-foreground">
						<LockKeyhole className="size-3.5" />
						Read-only · @{account.data?.account?.login}
					</div>
					{result && (
						<div className="flex items-center gap-2">
							<Button
								variant="ghost"
								size="sm"
								aria-label={directory ? 'Back to branches' : 'Change repository'}
								isDisabled={disabled}
								onPress={() => {
									setError('');
									if (directory) void browse({ operation: 'branches', page: 1 });
									else {
										setResult(undefined);
										setRevision('');
									}
								}}
							>
								<ArrowLeft className="size-4" />
							</Button>
							<span className="truncate font-semibold">
								{result.repository.replace('https://github.com/', '')}
							</span>
							{directory && (
								<code
									title={directory.commit}
									className="flex items-center gap-1 rounded-md bg-muted px-2 py-1 text-xs"
								>
									<GitCommitHorizontal className="size-4" />
									{directory.commit.slice(0, 7)}
								</code>
							)}
						</div>
					)}
					{!directory && (
						<form
							className="flex items-end gap-2"
							onSubmit={(event) => {
								event.preventDefault();
								if (disabled) return;
								if (branches) selectRevision(revision.trim());
								else if (gitHubRepository(repo, GITHUB_ORIGIN)) open('');
								else
									setError(
										'Enter owner/repository or a GitHub repository URL without credentials.',
									);
							}}
						>
							<TextField
								className="min-w-0 flex-1"
								label={branches ? 'Branch or commit' : 'Repository'}
								placeholder={branches ? 'Branch name or full commit SHA' : 'owner/repository'}
								value={branches ? revision : repo}
								onChange={branches ? setRevision : setRepo}
								isDisabled={disabled}
								maxLength={256}
							/>
							<Button
								type="submit"
								variant="primary"
								className="h-9"
								isDisabled={disabled || !(branches ? revision : repo).trim()}
							>
								Browse
							</Button>
						</form>
					)}
					{directory && (
						<div className="space-y-2">
							<p className="text-xs text-muted-foreground">
								Select up to {CHAT_LIMITS.repositoryPaths} files or folders. Leave all unchecked to
								include the entire repository.
							</p>
							{paths.length > 0 && (
								<div className="flex flex-wrap gap-1.5">
									{paths.map(({ path, type }) => (
										<button
											key={path}
											type="button"
											disabled={disabled}
											onClick={() => togglePath(path, type)}
											aria-label={`Deselect ${path}`}
											className="inline-flex max-w-full items-center gap-1 rounded-md border bg-muted px-2 py-1 text-xs"
										>
											<span className="truncate">{path}</span>
											<X className="size-3.5 shrink-0" />
										</button>
									))}
								</div>
							)}
						</div>
					)}
					{result && (
						<RepositoryBrowser
							result={result}
							disabled={disabled}
							paths={paths}
							onToggle={togglePath}
							onOpen={open}
							onRevision={selectRevision}
						/>
					)}
					{directory?.truncated && (
						<p className="text-xs text-muted-foreground">This directory listing is incomplete.</p>
					)}
					{loading && <output>Loading…</output>}
					{error && (
						<p role="alert" className="text-destructive">
							{error}
						</p>
					)}
					<div className="flex flex-wrap items-center justify-between gap-3">
						<p className="min-w-40 flex-1 text-xs text-muted-foreground">
							Chat can send selected source text to the model on demand. The commit stays pinned
							across messages.
						</p>
						{directory && (
							<Button
								variant="primary"
								isDisabled={disabled}
								isPending={saving}
								onPress={() => void attach()}
							>
								{paths.length > 0
									? `Pin ${paths.length} ${paths.length === 1 ? 'path' : 'paths'}`
									: 'Pin entire repository'}
							</Button>
						)}
					</div>
				</>
			)}
		</DialogModal>
	);
}

function RepositoryBrowser({
	result,
	disabled,
	paths,
	onToggle,
	onOpen,
	onRevision,
}: {
	result: Result;
	disabled: boolean;
	paths: AddRepository['paths'];
	onToggle: (path: string, type: 'file' | 'directory') => void;
	onOpen: (path: string, page?: number) => void;
	onRevision: (ref: string) => void;
}) {
	const { page } = result;
	const directory = 'entries' in result ? result : undefined;
	const branches = 'branches' in result ? result : undefined;
	return (
		<div className="overflow-hidden rounded-lg border">
			<div className="flex min-h-9 items-center gap-2 border-b bg-muted/50 px-3 text-xs font-medium text-muted-foreground">
				{directory?.path && (
					<Button
						size="sm"
						variant="ghost"
						aria-label="Parent directory"
						isDisabled={disabled}
						onPress={() => onOpen(directory.path.split('/').slice(0, -1).join('/'))}
					>
						<ArrowLeft className="size-4" />
					</Button>
				)}
				<span className="truncate">
					{branches ? 'Branches' : directory?.path || 'Repository root'}
				</span>
			</div>
			<div
				key={`${directory?.path}-${page}`}
				className="max-h-[min(34dvh,20rem)] divide-y overflow-y-auto"
			>
				{branches?.branches.map((branch) => (
					<button
						key={branch.value}
						type="button"
						disabled={disabled}
						className="flex min-h-10 w-full items-center gap-2 px-3 text-left hover:bg-muted"
						onClick={() => onRevision(branch.commit)}
					>
						<GitBranch className="size-4 shrink-0 text-muted-foreground" />
						<span className="flex-1 truncate">{branch.label}</span>
						<code className="text-xs text-muted-foreground">{branch.commit.slice(0, 7)}</code>
						<ChevronRight className="size-4" />
					</button>
				))}
				{directory?.entries.map(({ name, type }) => {
					const path = [directory.path, name].filter(Boolean).join('/');
					const checked = paths.some((item) => item.path === path);
					const folder = type === 'directory';
					const Icon = folder ? Folder : File;
					const unsupported = type !== 'file' && !folder;
					const tooDeep = !unsupported && !withinRepositoryDepth(path, type);
					return (
						<div key={name} className="flex min-h-10 items-center gap-2 px-3 hover:bg-muted/60">
							<input
								type="checkbox"
								aria-label={`Select ${path}`}
								className="size-4 shrink-0 accent-primary"
								checked={checked}
								disabled={
									disabled ||
									unsupported ||
									tooDeep ||
									path.length > CHAT_LIMITS.repositoryPathCharacters ||
									(!checked && paths.length >= CHAT_LIMITS.repositoryPaths)
								}
								onChange={() => {
									if (!unsupported) onToggle(path, type);
								}}
							/>
							<Icon className="size-4 shrink-0 text-muted-foreground" />
							{folder ? (
								<button
									className="flex min-h-10 min-w-0 flex-1 items-center justify-between gap-2 text-left"
									type="button"
									disabled={disabled || tooDeep}
									onClick={() => onOpen(path)}
								>
									<span className="truncate">{name}</span>
									<ChevronRight className="size-4 shrink-0 text-muted-foreground" />
								</button>
							) : (
								<span className="truncate">{name}</span>
							)}
							{tooDeep && <small className="shrink-0 text-muted-foreground">Depth limit</small>}
							{unsupported && <small className="ml-auto text-muted-foreground">{type}</small>}
						</div>
					);
				})}
				{(directory?.entries.length === 0 || branches?.branches.length === 0) && (
					<p className="p-3 text-muted-foreground">No entries found.</p>
				)}
			</div>
			{(page > 1 || result.next_page) && (
				<div className="flex items-center justify-between border-t p-1">
					<Button
						variant="ghost"
						size="sm"
						isDisabled={disabled || page === 1}
						onPress={() => onOpen(directory?.path ?? '', page - 1)}
					>
						Previous
					</Button>
					<span className="text-xs">Page {page}</span>
					<Button
						variant="ghost"
						size="sm"
						isDisabled={disabled || !result.next_page}
						onPress={() => onOpen(directory?.path ?? '', result.next_page ?? 1)}
					>
						Next
					</Button>
				</div>
			)}
		</div>
	);
}
