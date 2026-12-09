import { PersonalPublishingNotice } from '@/components/Account/PersonalPublishingNotice';
import { ChevronDown, GitPullRequest, RefreshCw } from 'lucide-react';
import { useLayoutEffect, useRef } from 'react';
import { toast } from 'sonner';
import {
	notebookChangeRequestScope,
	useNotebookChangeRequestPublisher,
} from '@/api/changeRequests';
import type { PublishChangeRequestAction } from '@/api/changeRequests';
import { Button } from '@/components/ui/Button';
import { DropdownMenu } from '@/components/ui/DropdownMenu';
import { changeRequestTerms } from '@/lib/git';

function openChangeRequestUrl(url: string): void {
	const opened = window.open(url, '_blank');
	if (opened) opened.opener = null;
	else window.location.assign(url);
}

function resolvePendingWindow(opened: Window | null, url: string): void {
	if (opened) opened.location.href = url;
	else window.location.assign(url);
}

export interface ChangeRequestActionsProps {
	projectId: string;
	notebookId: string;
	sessionId?: string;
	notebookTitle: string;
	provider?: string | null;
	canPublish: boolean;
}

export function ChangeRequestActions({
	projectId,
	notebookId,
	sessionId,
	notebookTitle,
	provider,
	canPublish,
}: ChangeRequestActionsProps) {
	const scope = notebookChangeRequestScope(projectId, notebookId);
	const currentScope = useRef(scope);
	useLayoutEffect(() => {
		currentScope.current = scope;
	}, [scope]);
	const publisher = useNotebookChangeRequestPublisher(projectId, notebookId);
	const activeChangeRequest = publisher.activeChangeRequest;
	const publishingAvailable = canPublish && !!sessionId && !!provider;
	if (!activeChangeRequest && !publishingAvailable) return null;

	const terms = changeRequestTerms(activeChangeRequest?.change_request.provider ?? provider ?? '');
	const publish = (action: PublishChangeRequestAction) => {
		if (!sessionId) return;
		const requestScope = scope;
		const pendingWindow = window.open('about:blank', '_blank');
		if (pendingWindow) pendingWindow.opener = null;
		publisher.mutate(
			{ sessionId, title: `Update ${notebookTitle}`, action },
			{
				onSuccess: (data) => {
					if (currentScope.current !== requestScope) {
						pendingWindow?.close();
						return;
					}
					resolvePendingWindow(pendingWindow, data.change_request.url);
					toast.success(
						`${action === 'update' ? 'Updated' : 'Opened'} ${terms.kind} #${data.change_request.number}`,
					);
				},
				onError: () => pendingWindow?.close(),
			},
		);
	};

	if (!activeChangeRequest) {
		return (
			<>
				<PersonalPublishingNotice provider={provider} />
				<Button
					variant="unstyled"
					className="flex h-8 items-center justify-center gap-1 rounded-md border border-input px-2 text-xs text-muted-foreground transition-colors hover:border-primary hover:text-primary max-md:size-11"
					isDisabled={publisher.isPending}
					onPress={() => publish('open')}
				>
					<GitPullRequest className="size-3 max-md:size-4" />
					<span className="max-md:sr-only">{publisher.isPending ? 'Opening…' : terms.open}</span>
				</Button>
			</>
		);
	}
	const viewButton = (
		<Button
			variant="unstyled"
			className={`flex h-8 items-center justify-center gap-1 border border-input px-2 text-xs text-muted-foreground transition-colors hover:border-primary hover:text-primary max-md:size-11 ${publishingAvailable ? 'rounded-l-md' : 'rounded-md'}`}
			onPress={() => openChangeRequestUrl(activeChangeRequest.change_request.url)}
		>
			<GitPullRequest className="size-3 max-md:size-4" />
			<span className="max-md:sr-only">{terms.view}</span>
		</Button>
	);
	if (!publishingAvailable) return viewButton;

	return (
		<div className="flex items-center">
			{activeChangeRequest.change_request.verification ? (
				<a
					className="text-xs underline"
					href={activeChangeRequest.change_request.verification.url}
					target="_blank"
					rel="noreferrer"
				>
					Verified commit {activeChangeRequest.change_request.verification.commit.slice(0, 7)}
				</a>
			) : null}
			<PersonalPublishingNotice provider={provider} />
			{viewButton}
			<DropdownMenu
				label={`${terms.kind} options`}
				icon={<ChevronDown className="size-3" />}
				triggerClassName="h-8 w-6 rounded-r-md border border-l-0 border-input hover:border-primary max-md:size-11"
				isDisabled={publisher.isPending}
				options={[
					{
						id: 'update',
						label: terms.update,
						icon: <RefreshCw className="size-3.5" />,
					},
					{
						id: 'create-new',
						label: terms.create,
						icon: <GitPullRequest className="size-3.5" />,
					},
				]}
				onAction={(action) => {
					if (action === 'update' || action === 'create-new') return publish(action);
				}}
			/>
		</div>
	);
}
