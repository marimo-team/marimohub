import { lazy, Suspense, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { operations } from '@marimo-hub/client';
import { gitHubRepository } from '@marimo-hub/core/git-repo';
import { apiClient, apiData } from '@/api/client';
import { useGitHubAccount } from '@/api/githubAccount';
import { useSessionHeartbeat } from '@/hooks/useSessionHeartbeat';
import { Button } from '@/components/ui/Button';
import { TextField } from '@/components/ui/TextField';

const VersionDiffView = lazy(() => import('@/components/Notebook/VersionDiffView'));

const publishRequestPath =
	'/api/v1/projects/{pid}/notebooks/{nid}/sessions/{sid}/publish-requests/{publish_request_id}';
const reviewTimeout = 120_000;

type PublishRequest =
	operations['notebooks.publish-requests.get']['responses'][200]['content']['application/json']['data'];

function unpublishedRequest(request: PublishRequest | undefined) {
	return request?.state === 'published' ? undefined : request;
}

export default function PublishReviewPage() {
	const { pid = '', nid = '', sid = '', publishRequestId = '' } = useParams();

	return (
		<PublishReview
			key={JSON.stringify([pid, nid, sid, publishRequestId])}
			pid={pid}
			nid={nid}
			sid={sid}
			publishRequestId={publishRequestId}
		/>
	);
}

function PublishReview({
	pid,
	nid,
	sid,
	publishRequestId,
}: {
	pid: string;
	nid: string;
	sid: string;
	publishRequestId: string;
}) {
	const [editedTitle, setTitle] = useState<string>();
	const [editedBody, setBody] = useState<string>();
	const navigate = useNavigate();
	const [selected, setSelected] = useState(0);
	const account = useGitHubAccount();
	const login = account.data?.account?.connected && account.data.account.login;
	const params = { path: { pid, nid, sid, publish_request_id: publishRequestId } };
	const queryClient = useQueryClient();
	const queryKey = ['publish-request', pid, nid, sid, publishRequestId];
	const review = useQuery({
		queryKey,
		queryFn: ({ signal }) =>
			apiData(apiClient.GET(publishRequestPath, { params, signal, timeout: reviewTimeout })),
		retry: false,
		staleTime: Infinity,
		gcTime: 0,
	});
	const request = review.data;
	const draft = unpublishedRequest(request);
	const confirmed = draft?.state === 'confirmed';
	const title = confirmed ? draft.title : (editedTitle ?? draft?.title ?? '');
	const body = confirmed ? draft.body : (editedBody ?? draft?.body ?? '');
	const dismiss = useMutation({
		mutationFn: () => apiData(apiClient.DELETE(publishRequestPath, { params })),
		onSuccess: () => queryClient.removeQueries({ queryKey, exact: true }),
	});
	const publish = useMutation({
		onError: () => review.refetch(),
		onSuccess: (url) => {
			const receipt: PublishRequest = { state: 'published', pull_request_url: url };
			queryClient.setQueryData(queryKey, receipt);
		},
		mutationFn: async () => {
			if (!draft || !login)
				throw new Error('Review the changes and connect your GitHub account first.');
			const result = await apiData(
				apiClient.POST(`${publishRequestPath}/confirm`, {
					params,
					body: { title, body },
					timeout: reviewTimeout,
				}),
			);
			return result.pull_request_url;
		},
	});
	const publishedUrl =
		publish.data ?? (request?.state === 'published' ? request.pull_request_url : undefined);
	const [heartbeatError, setHeartbeatError] = useState<Error>();
	useSessionHeartbeat({
		pid,
		nid,
		sid: draft && !publishedUrl && !dismiss.isSuccess && !heartbeatError ? sid : undefined,
		immediate: true,
		onSession: (session) => {
			if (session.status !== 'running') {
				setHeartbeatError(new Error('The editor session has ended.'));
				void review.refetch();
			}
		},
		onEnded: (_reason, error) => setHeartbeatError(error),
		onError: setHeartbeatError,
	});
	const file = draft?.files[selected];
	const repo = draft?.working_branch && gitHubRepository(draft.repo, 'https://github.com');
	const compareUrl =
		repo &&
		`${repo.url}/compare/${encodeURIComponent(draft.base_branch)}...${encodeURIComponent(draft.baseline_commit)}`;
	const dismissButton = (
		<Button
			isDisabled={publish.isPending || dismiss.isPending}
			onPress={() =>
				dismiss.mutate(undefined, {
					onSuccess: () => void navigate(`/projects/${pid}/notebooks/${nid}`),
				})
			}
		>
			Dismiss
		</Button>
	);
	return (
		<main className="mx-auto flex w-full max-w-5xl flex-col gap-4 p-6">
			<header className="flex flex-wrap items-center justify-between gap-3 border-b pb-4">
				<h1 className="text-xl font-semibold">Review pull request</h1>
				<Link className="text-sm underline" to={`/projects/${pid}/notebooks/${nid}`}>
					Back to editor
				</Link>
			</header>
			{dismiss.error && <p role="alert">{dismiss.error.message}</p>}
			{review.isPending && <p>Loading changes…</p>}
			{review.error && <p role="alert">{review.error.message}</p>}
			{heartbeatError && !publishedUrl && <p role="alert">{heartbeatError.message}</p>}
			{publishedUrl ? (
				<a className="underline" href={publishedUrl}>
					View pull request on GitHub
				</a>
			) : (
				draft && (
					<>
						<p>
							{draft.repo} · {draft.head_branch} → {draft.base_branch}
						</p>
						<p className="text-sm text-muted-foreground">
							Session changes since {draft.baseline_commit.slice(0, 12)}
						</p>
						{compareUrl && (
							<a className="text-sm underline" href={compareUrl} target="_blank" rel="noreferrer">
								Review previously committed branch changes on GitHub
							</a>
						)}
						{file ? (
							<>
								<label>
									Changed file{' '}
									<select
										className="rounded border bg-background p-1"
										value={selected}
										onChange={(event) => setSelected(Number(event.target.value))}
									>
										{draft.files.map((item, i) => (
											<option key={item.path} value={i}>
												{item.operation} · {item.path}
											</option>
										))}
									</select>
								</label>
								{file.before !== null && file.after !== null ? (
									<div className="max-h-[50vh] overflow-auto">
										<Suspense fallback="Loading diff…">
											<VersionDiffView
												fileName={file.path}
												oldCode={file.before}
												newCode={file.after}
											/>
										</Suspense>
									</div>
								) : (
									<p>
										Diff unavailable for this file.{' '}
										{file.sha256 && (
											<>
												SHA-256 <code>{file.sha256}</code>
											</>
										)}
									</p>
								)}
							</>
						) : (
							<p>
								No unsaved file changes. Publishing opens or returns the PR for the current branch.
							</p>
						)}
						{draft.working_branch && (
							<p className="text-sm text-muted-foreground">
								If this branch already has a PR, publishing updates its files and keeps its title
								and description.
							</p>
						)}
						<TextField
							label="PR title"
							value={title}
							onChange={setTitle}
							maxLength={256}
							isDisabled={publish.isPending || confirmed}
						/>
						<label className="flex flex-col gap-1.5 text-xs font-medium text-muted-foreground">
							Description
							<textarea
								aria-label="Description"
								className="min-h-24 rounded-md border bg-background p-2 text-sm text-foreground"
								value={body}
								maxLength={65536}
								disabled={publish.isPending || confirmed}
								onChange={(event) => setBody(event.target.value)}
							/>
						</label>
						{!login && (
							<Link to="/account/github" className="underline">
								Connect GitHub to publish
							</Link>
						)}

						{publish.error && <p role="alert">{publish.error.message}</p>}
						<div className="flex justify-end gap-2">
							{dismissButton}
							<Button
								isDisabled={
									!!heartbeatError ||
									!login ||
									dismiss.isPending ||
									!title.trim() ||
									publish.isPending ||
									review.isFetching
								}
								variant="primary"
								onPress={() => publish.mutate()}
							>
								{publish.isPending ? 'Publishing…' : login ? `Publish as @${login}` : 'Publish'}
							</Button>
						</div>
					</>
				)
			)}
			{review.isError && !draft && <div>{dismissButton}</div>}
		</main>
	);
}
