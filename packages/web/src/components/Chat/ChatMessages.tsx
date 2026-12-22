import { pinnedFileNames, prepareDraft } from '@marimo-hub/core/chat/skill-draft';
import type { SkillDraft } from '@marimo-hub/core/chat/skill-draft';
import { useId, useState } from 'react';
import {
	BookmarkPlus,
	Check,
	ChevronRight,
	Copy,
	LoaderCircle,
	Pencil,
	ThumbsUp,
	ThumbsDown,
} from 'lucide-react';
import type { ChatRepository, ChatSkillPin, ChatRating, ChatUIMessage } from '@/api/conversations';
import { Button } from '@/components/ui';
import { useCopyToClipboard } from '@/hooks/useCopyToClipboard';
import { formatAbsolute } from '@/lib/time';
import { cn } from '@/lib/utils';
import { AttachmentPreview } from './AttachmentPreview';
import { AssistantMessage } from './AssistantMessage';
import { skillDraftSource } from './skillDraft';
import { ToolActivity } from './ToolActivity';
import { messageBlocks } from './toolActivityModel';
import type { MessageBlock } from './toolActivityModel';
import type { DecidePermission } from './PermissionCard';

type ActivityProps = {
	onDecide: DecidePermission;
	onInspect?: (toolCallId: string) => void;
	inspecting?: string | null;
};

function messageText(message: ChatUIMessage): string {
	return message.parts.flatMap((part) => (part.type === 'text' ? [part.text] : [])).join('\n\n');
}

function Blocks({ blocks, ...activity }: ActivityProps & { blocks: readonly MessageBlock[] }) {
	return blocks.map((block) =>
		block.kind === 'text' ? (
			<AssistantMessage key={block.key} content={block.text} />
		) : (
			<ToolActivity key={block.key} calls={block.calls} {...activity} />
		),
	);
}

function Work({
	blocks,
	active,
	...activity
}: ActivityProps & { blocks: readonly MessageBlock[]; active: boolean }) {
	const calls = blocks.flatMap((block) => (block.kind === 'tools' ? block.calls : []));
	const { inspecting } = activity;
	const inspectingHere = Boolean(inspecting) && calls.some((call) => call.id === inspecting);
	// The user's toggle holds until the inspected call changes; a new `?inspect=`
	// link into this section then opens it, while other sections keep their choice.
	const [toggled, setToggled] = useState<{ inspecting: typeof inspecting; open: boolean } | null>(
		null,
	);
	const hasSkillReview = calls.some((call) => call.permission?.kind === 'skill_update');
	const expanded =
		toggled !== null && toggled.inspecting === inspecting
			? toggled.open
			: inspectingHere || (toggled?.open ?? hasSkillReview);
	const id = useId();
	const failed = calls.filter((call) => call.status === 'failed').length;
	const waiting = calls.some((call) => call.permission?.status === 'open');
	const open = active || expanded;
	return (
		<section aria-label="Assistant work" className="mb-4">
			<button
				type="button"
				aria-expanded={open}
				aria-controls={id}
				aria-disabled={active}
				onClick={() => {
					if (!active) setToggled({ inspecting, open: !open });
				}}
				className="flex w-full items-center gap-2 border-b border-border/60 pb-2 max-md:min-h-11 text-left text-xs text-muted-foreground outline-none hover:text-foreground focus-visible:rounded-sm focus-visible:ring-2 focus-visible:ring-ring"
			>
				{active ? (
					<LoaderCircle className="size-3.5 animate-spin motion-reduce:animate-none" aria-hidden />
				) : null}
				<span>
					{waiting ? 'Waiting for permission' : active ? 'Working' : 'Worked'} · {calls.length}{' '}
					{calls.length === 1 ? 'step' : 'steps'}
				</span>
				{failed > 0 ? (
					<span className="text-destructive">
						{' · '}
						{failed} failed
					</span>
				) : null}
				<ChevronRight className={cn('size-3.5', open && 'rotate-90')} aria-hidden />
			</button>
			<div id={id} hidden={!open} className="space-y-3 border-l border-border/60 pl-3 pt-3">
				<Blocks blocks={blocks} {...activity} />
			</div>
		</section>
	);
}

function AssistantReply({ message, ...activity }: ActivityProps & { message: ChatUIMessage }) {
	const blocks = messageBlocks(message);
	const lastTool = blocks.findLastIndex((block) => block.kind === 'tools');
	const work = blocks.slice(0, lastTool + 1);
	const active = work.some(
		(block) =>
			block.kind === 'tools' &&
			block.calls.some((call) => call.status === 'running' || call.permission?.status === 'open'),
	);
	return (
		<>
			{work.length > 0 ? (
				<Work key={active ? 'active' : 'settled'} blocks={work} active={active} {...activity} />
			) : null}
			<div className="space-y-4">
				<Blocks blocks={blocks.slice(lastTool + 1)} {...activity} />
			</div>
		</>
	);
}

type MessageActions = {
	onSaveSkill?: (draft: SkillDraft) => void;
	onReuse?: (text: string, skills?: ChatSkillPin[]) => void;
	canReuse?: boolean;
	onRate?: (mid: string, rating: ChatRating | null) => void;
	ratingDisabled?: boolean;
};

function Message({
	fileNames,
	onSaveSkill,
	onRate,
	ratingDisabled,
	message,
	onReuse,
	canReuse,
	...activity
}: ActivityProps &
	MessageActions & {
		message: ChatUIMessage;
		fileNames: string[];
	}) {
	const { copied, copy } = useCopyToClipboard();
	const text = messageText(message);
	const user = message.role === 'user';
	const [declined, setDeclined] = useState(false);
	const { proposal, workflow } = onSaveSkill ? skillDraftSource(message, fileNames) : {};
	const createdAt = message.metadata?.created_at;
	const requested = message.metadata?.requested_skills;
	const pins = user ? requested : message.metadata?.loaded_skills;
	const issue = message.metadata?.skill_issue;
	const actionClass =
		'flex size-7 max-md:size-11 items-center justify-center rounded-full outline-none hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-40';
	return (
		<article
			id={`chat-message-${message.id}`}
			aria-label={user ? 'Your message' : 'Assistant message'}
			className={cn('group/message min-w-0', user && 'flex flex-col items-end')}
		>
			{pins?.length ? (
				<div className="mb-1.5 flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
					{user ? 'Requested' : 'Loaded'}{' '}
					{pins.map((pin) => (
						<span
							key={pin.ref}
							title={`${pin.ref} · ${pin.revision}`}
							className="rounded-md bg-muted px-2 py-1 font-medium break-all"
						>
							/{pin.name}
						</span>
					))}
				</div>
			) : null}
			{issue && (
				<p role="alert" className="text-sm text-destructive wrap-anywhere">
					{issue.reason === 'context_limit'
						? 'Selected skills did not fit in context. Send a new message with fewer skills.'
						: `Changed or unavailable skills (${issue.names.map((name) => `/${name}`).join(', ')}). Remove or reselect them before sending again.`}
				</p>
			)}
			{user ? (
				<div className="max-w-[90%] whitespace-pre-wrap [overflow-wrap:anywhere] rounded-3xl rounded-br-lg bg-blue-50 px-4 py-2.5 text-sm leading-6 text-blue-950 dark:bg-blue-400/15 dark:text-blue-100 sm:max-w-[85%]">
					{message.parts.some((part) => part.type === 'file') && (
						<div className="flex flex-wrap gap-2">
							{message.parts.map(
								(part, index) =>
									part.type === 'file' && (
										<AttachmentPreview
											key={message.metadata?.attachments?.[index]?.id ?? part.url}
											name={part.filename ?? 'Attachment'}
											mediaType={part.mediaType}
											url={part.url}
											size={message.metadata?.attachments?.[index]?.size}
										/>
									),
							)}
						</div>
					)}
					{text}
				</div>
			) : (
				<AssistantReply message={message} {...activity} />
			)}
			{proposal && onSaveSkill && !issue && (
				<div className="mt-3 flex flex-wrap items-center gap-2 rounded-lg border p-3 text-sm">
					<span className="mr-auto font-medium break-all">
						{declined ? 'Draft declined' : 'Skill draft'} · {proposal.name}
					</span>
					{!declined && (
						<Button size="sm" variant="ghost" onPress={() => setDeclined(true)}>
							Decline
						</Button>
					)}
					<Button
						size="sm"
						onPress={() => {
							setDeclined(false);
							onSaveSkill(proposal);
						}}
					>
						{declined ? 'Reopen draft' : 'Review draft'}
					</Button>
				</div>
			)}
			{!issue && (text || (!user && onRate)) ? (
				<div
					className={cn(
						'mt-1 flex min-h-8 items-center gap-1 text-muted-foreground transition-opacity group-focus-within/message:opacity-100 [@media(hover:hover)]:opacity-0 [@media(hover:hover)]:group-hover/message:opacity-100',
						user && 'justify-end',
						message.metadata?.rating && '[@media(hover:hover)]:opacity-100',
					)}
				>
					{createdAt ? (
						<time dateTime={createdAt} className="mr-2 text-[11px]">
							{formatAbsolute(createdAt)}
						</time>
					) : null}
					{!user &&
						onRate &&
						(['up', 'down'] as const).map((rating) => {
							const Icon = rating === 'up' ? ThumbsUp : ThumbsDown;
							const selected = message.metadata?.rating === rating;
							const label = rating === 'up' ? 'Thumbs up' : 'Thumbs down';
							return (
								<button
									key={rating}
									type="button"
									title={label}
									aria-label={label}
									aria-pressed={selected}
									disabled={ratingDisabled}
									className={cn(actionClass, selected && 'bg-muted text-foreground')}
									onClick={() => onRate(message.id, selected ? null : rating)}
								>
									<Icon className="size-3.5" aria-hidden />
								</button>
							);
						})}
					{text && (
						<button
							type="button"
							aria-label={copied ? 'Copied message' : 'Copy message'}
							title={copied ? 'Copied' : 'Copy message'}
							onClick={() => void copy(text)}
							className={actionClass}
						>
							{copied ? (
								<Check className="size-3.5" aria-hidden />
							) : (
								<Copy className="size-3.5" aria-hidden />
							)}
						</button>
					)}
					{onSaveSkill && workflow && (
						<button
							type="button"
							aria-label="Save as skill"
							title="Save as skill"
							className={actionClass}
							onClick={() => onSaveSkill(prepareDraft(workflow, fileNames))}
						>
							<BookmarkPlus className="size-3.5" aria-hidden />
						</button>
					)}
					{user && onReuse ? (
						<button
							type="button"
							aria-label="Use message as draft"
							title={canReuse ? 'Use message as draft' : 'Clear your draft to reuse this message'}
							disabled={!canReuse}
							onClick={() => (requested?.length ? onReuse(text, requested) : onReuse(text))}
							className={actionClass}
						>
							<Pencil className="size-3.5" aria-hidden />
						</button>
					) : null}
				</div>
			) : null}
		</article>
	);
}

export function ChatMessages({
	messages,
	repositories,
	onReuse,
	canReuse = true,
	...activity
}: ActivityProps &
	MessageActions & {
		messages: readonly ChatUIMessage[];
		repositories?: readonly ChatRepository[];
	}) {
	const fileNames = [
		...pinnedFileNames(repositories),
		...messages.flatMap(({ parts }) =>
			parts.flatMap((part) => (part.type === 'file' && part.filename ? [part.filename] : [])),
		),
	];
	return messages.map((message) => (
		<Message
			key={message.id}
			message={message}
			fileNames={fileNames}
			onReuse={onReuse}
			canReuse={canReuse}
			{...activity}
		/>
	));
}
