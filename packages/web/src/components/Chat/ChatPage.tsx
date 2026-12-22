import type { SkillDraft } from '@marimo-hub/core/chat/skill-draft';
import { useEffect, useMemo, useRef, useState } from 'react';
import { Database, PanelLeft, Plus, ShieldCheck } from 'lucide-react';
import { Link, Navigate, useParams } from 'react-router-dom';
import { Button, ConfirmDialog } from '@/components/ui';
import { PageTitle } from '@/components/ui/PageTitle';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { userQueryOptions } from '@/api/hooks';
import type { ConversationKeys } from '@/api/conversations';
import { conversationKeys, useRateMessage } from '@/api/conversations';
import { canManageProject } from '@/lib/roles';
import { ChatMessages } from './ChatMessages';
import { ChatEmptyState } from './ChatEmptyState';
import { ContinuationControls } from './ContinuationControls';
import { ChatComposer } from './ChatComposer';
import { RepositoryPicker } from './RepositoryPicker';
import { McpPicker } from './McpPicker';
import { SkillPicker } from './SkillPicker';
import { ConversationSidebar } from './ConversationSidebar';
import { ChatProgress } from './ToolActivity';
import { PermissionsDialog } from './PermissionsDialog';
import { NotebookPane } from './NotebookPane';
import { ContextInspector, MissingInspector } from './ContextInspector';
import { PaneDivider } from './PaneDivider';
import { useProjectChatController } from './useProjectChatController';

function DraftMessages({
	chat,
	failed = false,
}: {
	chat: Pick<
		ReturnType<typeof useProjectChatController>,
		'queue' | 'failed' | 'draftOccupied' | 'restore' | 'sendQueued' | 'canSend' | 'removeQueued'
	>;
	failed?: boolean;
}) {
	const items = failed ? chat.failed : chat.queue;
	if (items.length === 0) return null;
	return (
		<section
			aria-label={failed ? 'Failed messages' : 'Queued messages'}
			className="mx-auto mb-2 max-w-3xl rounded-lg border bg-muted/40 p-3 text-sm"
		>
			<p className="mb-2 text-xs font-medium text-muted-foreground">
				{failed
					? items.some((item) => item.recovery === 'restore')
						? 'Messages to recover'
						: 'Couldn’t send'
					: items[0].held
						? 'Paused for connection setup · send when ready'
						: 'Queued · sends after this response'}
			</p>
			<ul className="space-y-2">
				{items.map((item, index) => (
					<li key={item.id} className="flex flex-wrap items-start gap-2">
						<span className="min-w-0 basis-full whitespace-pre-wrap break-words sm:flex-1">
							{item.draft.text}
							{item.draft.model && (
								<small className="block wrap-anywhere text-muted-foreground">
									{item.draft.model}
								</small>
							)}
							{item.draft.skills.length > 0 && (
								<small className="block text-muted-foreground">
									{item.draft.skills.map((s) => `/${s.name}`).join(' ')}
								</small>
							)}
							{item.draft.attachments.length > 0 && (
								<small className="block text-muted-foreground">
									{item.draft.attachments.map((file) => file.upload.name).join(', ')}
								</small>
							)}
							{item.recovery === 'restore' && (
								<small className="block text-muted-foreground">
									{chat.draftOccupied
										? 'Clear your current draft to restore this message.'
										: 'Check the conversation before sending again.'}
								</small>
							)}
						</span>
						{item.recovery === 'restore' && (
							<Button size="sm" isDisabled={chat.draftOccupied} onPress={() => chat.restore(item)}>
								Restore draft
							</Button>
						)}
						{(item.recovery === 'retry' || item.held) && (
							<Button
								size="sm"
								aria-label={item.held ? `Send queued message ${index + 1}` : undefined}
								isDisabled={!chat.canSend}
								onPress={() => chat.sendQueued(item)}
							>
								{item.held ? 'Send' : 'Retry message'}
							</Button>
						)}
						<Button
							variant="ghost"
							size="sm"
							aria-label={`Remove ${failed ? 'failed' : 'queued'} message ${index + 1}`}
							onPress={() => chat.removeQueued(item.id)}
						>
							Remove
						</Button>
					</li>
				))}
			</ul>
		</section>
	);
}

function ProjectChat({ keys, failed }: { keys: ConversationKeys; failed: boolean }) {
	const { pid, verified } = keys;
	const c = useProjectChatController(keys);
	const rate = useRateMessage(keys);
	const [picker, setPicker] = useState<'mcp' | 'skills' | 'github' | SkillDraft>();
	const addContext = useRef<HTMLButtonElement>(null);
	const closePicker = () => {
		setPicker(undefined);
		// Loading an empty conversation replaces the trigger React Aria would restore.
		requestAnimationFrame(() => {
			if (document.activeElement === document.body) addContext.current?.focus();
		});
	};
	const cid = c.cid;
	if (failed) return null;
	if (c.capabilities && !c.capabilities.chat.available)
		return <Navigate to={`/projects/${encodeURIComponent(pid)}`} replace />;
	const issue = c.skillIssue;
	const unavailable = issue?.reason === 'unavailable' ? new Set(issue.names) : undefined;
	const invalid = unavailable
		? c.messages.at(-2)?.metadata?.requested_skills?.filter((pin) => unavailable.has(pin.name))
		: undefined;
	const composerElement = (
		<>
			<DraftMessages chat={c} failed />
			<ChatComposer
				home={c.home}
				modelPicker={c.modelPicker}
				addContextRef={addContext}
				onOpenPicker={setPicker}
				pid={pid}
				skills={c.skills}
				repositories={c.conversation?.context.repositories ?? []}
				repositoryBusy={c.repositoryBusy}
				removeRepository={c.removeRepository}
				unavailableSkills={[...(invalid ?? []), ...c.review]}
				onSelectSkill={c.addSkill}
				removeSkill={c.removeSkill}
				attachments={c.attachments}
				reading={c.reading}
				addFiles={(files) => void c.addFiles(files)}
				removeFile={c.removeFile}
				onToggleNotebook={() => void c.openPane()}
				notebookOpen={c.paneOpen && !c.inspect}
				notebookDisabled={c.creating || Boolean(c.cid && (c.detail.isPending || c.detail.isError))}
				notebookTitle={
					c.conversation?.context.working_notebook
						? (c.notebooks.find(
								(notebook) => notebook.id === c.conversation?.context.working_notebook,
							)?.title ?? 'Notebook')
						: undefined
				}
				error={c.error}
				composer={c.composer}
				draft={c.draft}
				onDraftChange={c.setDraft}
				onSubmit={() => void c.submit()}
				canSubmit={c.canSubmit}
				queueing={!c.canSend && c.canQueue}
				onStop={c.canStop ? () => void c.stopTurn() : undefined}
			/>
		</>
	);
	return (
		<section
			inert={!verified}
			aria-busy={!verified}
			className="m-2 flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden rounded-lg border bg-card sm:m-3"
		>
			<PageTitle>Chat</PageTitle>
			{picker === 'github' && (
				<RepositoryPicker
					key={cid}
					pid={pid}
					busy={c.repositoryBusy}
					onClose={closePicker}
					onAdd={c.addRepository}
				/>
			)}
			{picker === 'mcp' && (
				<McpPicker
					keys={keys}
					cid={cid}
					creating={c.creating}
					onClose={closePicker}
					onChange={c.setMcpExcluded}
				/>
			)}
			{(picker === 'skills' || typeof picker === 'object') && (
				<SkillPicker
					pid={pid}
					transcript={c.transcript}
					draft={typeof picker === 'object' ? picker : undefined}
					onClose={closePicker}
					onSelect={c.addSkill}
					onSaved={c.skillsSaved}
				/>
			)}
			{c.permissionsOpen && (
				<PermissionsDialog keys={keys} onClose={() => c.setPermissionsOpen(false)} />
			)}
			<div className="flex min-h-0 flex-1">
				<ConversationSidebar
					open={c.historyOpen}
					onClose={() => c.setHistoryOpen(false)}
					items={c.conversations}
					selected={c.cid}
					busy={c.busy}
					loading={c.list.isPending}
					error={c.list.error?.message}
					onRetry={() => void c.list.refetch()}
					onSelect={(id) => c.select(id)}
					onDelete={c.setDeleting}
				/>
				<div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-auto lg:flex-row lg:overflow-hidden">
					<div className="@container flex min-h-0 min-w-0 flex-1 flex-col">
						<header className="flex shrink-0 items-center justify-between gap-3 px-3 py-2 sm:px-5">
							<div className="flex min-w-0 items-center gap-2 text-xs text-muted-foreground">
								<Button
									variant="ghost"
									size="sm"
									aria-label="History"
									aria-expanded={c.historyOpen}
									aria-controls={c.historyOpen ? 'chat-conversations' : undefined}
									onPress={() => c.setHistoryOpen(!c.historyOpen)}
								>
									<PanelLeft className="size-4" aria-hidden />
								</Button>
								<span className="truncate">{c.project.name}</span>
								<span aria-hidden>/</span>
								<span className="truncate font-medium text-foreground">
									{c.home ? 'New chat' : (c.conversation?.title ?? 'Conversation')}
								</span>
							</div>
							<div className="flex shrink-0 items-center gap-1">
								{c.capabilities?.integrations.available && (
									<Link
										to={`/projects/${pid}/connection-setup?from=chat`}
										target="_blank"
										rel="noopener noreferrer"
										className="inline-flex items-center gap-2 rounded-md p-2 text-sm hover:bg-accent"
									>
										<Database className="size-4" aria-hidden />
										<span className="@max-3xl:sr-only">Set up a connection</span>
									</Link>
								)}
								<Button variant="ghost" size="sm" onPress={() => c.setPermissionsOpen(true)}>
									<ShieldCheck className="size-4" aria-hidden />
									<span className="@max-3xl:sr-only">Permissions</span>
								</Button>

								<Button
									variant="ghost"
									size="sm"
									onPress={() => c.select(null)}
									isDisabled={c.busy}
								>
									<Plus className="size-4" aria-hidden />
									<span className="@max-3xl:sr-only">New chat</span>
								</Button>
							</div>
						</header>
						{/* oxlint-disable jsx-a11y/no-noninteractive-tabindex -- Keyboard users need to focus this scroll container to navigate long replies. */}
						<section
							ref={c.scroll.transcript}
							onScroll={c.scroll.onScroll}
							onWheel={c.scroll.onWheel}
							aria-label="Chat history"
							tabIndex={0}
							className="min-h-0 flex-1 overflow-auto px-3 pb-3 outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring sm:px-6"
						>
							{c.detail.isError || (c.list.isError && !c.historyOpen) ? (
								<div
									role="alert"
									className="mx-auto mb-4 max-w-3xl rounded-lg border border-destructive/30 p-3 text-sm"
								>
									<p>{c.detail.error?.message ?? c.list.error?.message}</p>
									<Button
										className="mt-3"
										onPress={() => {
											if (c.cid) void c.detail.refetch();
											void c.list.refetch();
										}}
									>
										Retry
									</Button>
								</div>
							) : null}
							{c.cid && c.detail.isPending ? (
								<output className="block py-10 text-center text-sm text-muted-foreground">
									Loading conversation…
								</output>
							) : null}
							{c.home ? (
								<ChatEmptyState
									project={c.project}
									capabilities={c.capabilities}
									composer={composerElement}
									onPickPrompt={(prompt) => c.pickPrompt(prompt)}
								/>
							) : (
								<div
									ref={c.scroll.content}
									role="log"
									aria-label="Conversation"
									aria-live={c.live ? 'off' : 'polite'}
									className="mx-auto max-w-3xl space-y-4 pt-4"
								>
									<ChatMessages
										messages={c.messages}
										repositories={c.conversation?.context.repositories}
										onSaveSkill={
											!c.busy &&
											c.capabilities?.integrations.available &&
											canManageProject(c.project.your_role)
												? setPicker
												: undefined
										}
										onRate={
											cid && c.capabilities?.chat.feedback !== false
												? (mid, rating) => rate.mutate({ cid, mid, rating })
												: undefined
										}
										ratingDisabled={c.busy || rate.isPending}
										onReuse={c.pickPrompt}
										canReuse={!c.draft && c.skills.length === 0}
										onDecide={c.decidePermission}
										onInspect={c.setInspect}
										inspecting={c.inspect}
									/>
									{!c.busy ? (
										<ContinuationControls
											continuation={c.conversation?.continuation}
											skillIssue={Boolean(issue)}
											busy={c.busy}
											onResume={c.resume}
											onDismiss={c.dismissTask}
										/>
									) : null}
									{c.busy ? (
										<ChatProgress calls={c.latestTools} writing={c.live && c.latestWriting} />
									) : null}
									<DraftMessages chat={c} />
								</div>
							)}
						</section>
						{/* oxlint-enable jsx-a11y/no-noninteractive-tabindex */}
						{!c.home ? (
							<div className="max-h-[45%] shrink-0 overflow-y-auto px-3 pb-3 pt-2 sm:px-6">
								{composerElement}
							</div>
						) : null}
					</div>
					{(c.inspected || c.inspectMissing || c.paneOpen) && c.cid ? (
						<PaneDivider width={c.paneWidth} onWidth={c.setPaneWidth} />
					) : null}
					{c.inspectMissing && c.cid ? (
						<MissingInspector width={c.paneWidth} onClose={() => c.setInspect(null)} />
					) : c.inspected && c.cid ? (
						<ContextInspector
							key={c.inspected.id}
							pid={pid}
							entry={c.inspected}
							notebooks={c.notebooks}
							permalink={c.inspectPermalink}
							width={c.paneWidth}
							onShowNotebook={(id) => void c.showNotebook(id)}
							onClose={() => c.setInspect(null)}
						/>
					) : c.paneOpen && c.cid ? (
						<NotebookPane
							key={c.cid}
							pid={pid}
							workingNotebook={c.conversation?.context.working_notebook ?? undefined}
							notebooks={c.notebooks}
							busy={c.busy}
							width={c.paneWidth}
							onChange={c.setWorkingNotebook}
							onClose={() => c.setPaneOpen(false)}
						/>
					) : null}
				</div>
			</div>
			<ConfirmDialog
				isOpen={Boolean(c.deleting)}
				onClose={() => c.setDeleting(null)}
				title="Delete conversation"
				description="This removes the saved conversation from your history."
				confirmLabel="Delete"
				variant="danger"
				isPending={c.removing}
				confirmDisabled={!verified}
				onConfirm={() => void c.deleteSelected()}
			/>
		</section>
	);
}

export function ChatPage() {
	const { pid = '' } = useParams();
	const client = useQueryClient();
	const identity = useQuery({
		...userQueryOptions(),
		refetchOnMount: 'always',
		refetchOnWindowFocus: 'always',
	});
	const verified = identity.isSuccess && identity.fetchStatus === 'idle';
	const owner = identity.isFetchedAfterMount ? identity.data?.id : undefined;
	const keys = useMemo(
		() => (owner ? conversationKeys(owner, pid, verified) : null),
		[owner, pid, verified],
	);
	// A fast /me can settle before React renders the disabled queries.
	useEffect(() => {
		if (keys?.verified) {
			for (const queryKey of [keys.list, keys.mcpCatalog, keys.permissions]) {
				void client.refetchQueries({ queryKey, type: 'active' }, { cancelRefetch: false });
			}
		}
	}, [client, keys, identity.dataUpdatedAt]);
	return (
		<>
			{identity.isError && (
				<div role="alert" className="m-auto space-y-2 text-center text-sm">
					<p>Couldn’t verify your account.</p>
					<Button isDisabled={identity.isFetching} onPress={() => void identity.refetch()}>
						Retry
					</Button>
				</div>
			)}
			{keys && (
				<ProjectChat key={JSON.stringify(keys.list)} keys={keys} failed={identity.isError} />
			)}
		</>
	);
}

export default ChatPage;
