import type { ChatRepository, ChatSkillPin } from '@/api/conversations';
import { CHAT_LIMITS } from '@marimo-hub/core/chat/limits';
import { useRef, useState } from 'react';
import type { RefObject } from 'react';
import {
	ArrowUp,
	Check,
	BookMarked,
	TriangleAlert,
	X,
	Blocks,
	Server,
	ChevronRight,
	ListPlus,
	Notebook,
	Paperclip,
	Plus,
	Square,
} from 'lucide-react';
import { Button, DropdownMenu, IconButton } from '@/components/ui';
import { attachmentLimitMessage, fileAccept, uploadDataUrl } from '@/lib/chatFiles';
import type { DraftFile } from '@/lib/chatFiles';
import { cn } from '@/lib/utils';
import { useSkillAutocomplete } from './useSkillAutocomplete';
import { AttachmentPreview } from './AttachmentPreview';

const pickerOptions = (githubDisabled: boolean) =>
	[
		{ id: 'skills', title: 'Skills', icon: Blocks },
		{ id: 'github', title: 'GitHub repository', icon: BookMarked },
		{ id: 'mcp', title: 'MCP servers', icon: Server },
	].map(({ id, title, icon }) => ({
		id,
		isDisabled: id === 'github' && githubDisabled,
		icon,
		label: (
			<>
				{title}
				<ChevronRight className="ml-auto size-4 text-muted-foreground" aria-hidden />
			</>
		),
	}));

interface ContextChipsProps {
	skills: ChatSkillPin[];
	repositories: ChatRepository[];
	removeRepository: (pin: ChatRepository) => Promise<void>;
	repositoryBusy: boolean;
	unavailableSkills?: ChatSkillPin[];
	removeSkill: (ref: string) => void;
}

function ContextChips({
	repositories,
	repositoryBusy,
	removeRepository,
	skills,
	unavailableSkills,
	removeSkill,
}: ContextChipsProps) {
	if (repositories.length === 0 && skills.length === 0) return null;
	const chipClass =
		'inline-flex min-h-7 max-w-full items-center gap-1.5 rounded-lg border bg-muted/60 px-2 py-1 text-xs font-medium hover:bg-muted disabled:opacity-60';
	return (
		<div className="flex flex-wrap gap-1.5">
			{repositories.map((pin) => {
				const name = pin.repository.replace('https://github.com/', '');
				const paths = pin.paths
					.map((item) => (item.type === 'directory' ? `${item.path}/` : item.path))
					.join(', ');
				const title = `${name}@${pin.ref} · ${paths || 'Entire repository'}`;
				return (
					<button
						key={JSON.stringify(pin)}
						type="button"
						disabled={repositoryBusy}
						title={title}
						aria-label={`Remove repository ${title}`}
						onClick={() => void removeRepository(pin)}
						className={chipClass}
					>
						<BookMarked className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
						<span className="truncate">{name}</span>
						<code className="text-muted-foreground">{pin.ref.slice(0, 7)}</code>
						{paths && <span className="truncate border-l pl-1.5 font-normal">{paths}</span>}
						<X className="size-3.5 shrink-0" aria-hidden />
					</button>
				);
			})}
			{skills.map((skill) => {
				const stale = unavailableSkills?.some(
					(pin) => pin.ref === skill.ref && pin.revision === skill.revision,
				);
				return (
					<button
						key={skill.ref}
						type="button"
						className={cn(chipClass, stale && 'border-destructive/50 text-destructive')}
						aria-label={`Remove skill ${skill.name}${stale ? ' (changed or unavailable)' : ''}`}
						title={`${skill.ref} · ${skill.revision}`}
						onClick={() => removeSkill(skill.ref)}
					>
						{stale ? (
							<TriangleAlert className="size-3.5 shrink-0" />
						) : (
							<Blocks className="size-3.5 shrink-0 text-muted-foreground" />
						)}
						<span className="truncate">{skill.name}</span>
						<X className="size-3.5 shrink-0" />
					</button>
				);
			})}
		</div>
	);
}

export function ChatComposer({
	home,
	modelPicker,
	pid,
	skills,
	repositories,
	removeRepository,
	repositoryBusy,
	unavailableSkills,
	removeSkill,
	onSelectSkill,
	addContextRef,
	onOpenPicker,
	attachments,
	reading,
	addFiles,
	removeFile,
	error,
	composer,
	draft,
	onDraftChange,
	onSubmit,
	canSubmit,
	queueing = false,
	onStop,
	onToggleNotebook,
	notebookTitle,
	notebookOpen,
	notebookDisabled,
}: ContextChipsProps & {
	home: boolean;
	modelPicker?: { models: string[]; model: string; setModel: (id: string) => void };
	pid: string;
	onSelectSkill: (skill: ChatSkillPin) => void;
	addContextRef: RefObject<HTMLButtonElement | null>;
	onOpenPicker: (picker: 'skills' | 'mcp' | 'github') => void;
	attachments: DraftFile[];
	reading: boolean;
	addFiles: (files: File[]) => void;
	removeFile: (index: number) => void;
	onToggleNotebook: () => void;
	notebookTitle?: string;
	notebookOpen: boolean;
	notebookDisabled: boolean;
	error?: string | null;
	composer: RefObject<HTMLTextAreaElement | null>;
	draft: string;
	onDraftChange: (draft: string) => void;
	onSubmit: () => void;
	canSubmit: boolean;
	/** A turn is running, so a submitted message waits in the queue until it ends. */
	queueing?: boolean;
	/** Present while a turn runs in this tab; stops it. */
	onStop?: () => void;
}) {
	const slash = useSkillAutocomplete(pid, draft, skills, composer, onDraftChange, onSelectSkill);
	const picker = useRef<HTMLInputElement>(null);
	const [dragging, setDragging] = useState(false);
	const hasMessage = Boolean(draft.trim() || attachments.length > 0);
	return (
		<div className="mx-auto w-full max-w-3xl">
			{error ? (
				<p role="alert" className="mb-3 text-sm text-destructive">
					{error}
				</p>
			) : null}
			<form
				onDragOver={(event) => {
					if (event.dataTransfer.types.includes('Files')) {
						event.preventDefault();
						setDragging(true);
					}
				}}
				onDragLeave={(event) => {
					if (
						!(
							event.relatedTarget instanceof Node &&
							event.currentTarget.contains(event.relatedTarget)
						)
					)
						setDragging(false);
				}}
				onDrop={(event) => {
					if (event.dataTransfer.files.length === 0) return;
					event.preventDefault();
					setDragging(false);
					addFiles([...event.dataTransfer.files]);
				}}
				onPaste={(event) => {
					if (event.clipboardData.files.length === 0) return;
					event.preventDefault();
					addFiles([...event.clipboardData.files]);
				}}
				onSubmit={(event) => {
					event.preventDefault();
					onSubmit();
				}}
				className={cn(
					'flex flex-col gap-2 rounded-2xl border border-input bg-background transition-[border-color,box-shadow] focus-within:border-ring focus-within:ring-2 focus-within:ring-ring/30',
					modelPicker && '@container/composer',
					dragging && 'ring-2 ring-ring',
					home ? 'px-4 py-3' : 'px-3 py-2',
				)}
			>
				<input
					ref={picker}
					type="file"
					multiple
					accept={fileAccept}
					hidden
					aria-label="Choose attachments"
					onChange={(event) => {
						addFiles([...(event.target.files ?? [])]);
						event.target.value = '';
					}}
				/>
				{attachments.length > 0 && (
					<div className="flex flex-wrap gap-2">
						{attachments.map(({ key, size, upload }, index) => (
							<AttachmentPreview
								key={key}
								name={upload.name}
								mediaType={upload.mediaType}
								size={size}
								url={uploadDataUrl(upload)}
								onRemove={() => removeFile(index)}
							/>
						))}
					</div>
				)}
				{reading && <output className="text-xs text-muted-foreground">Reading attachments…</output>}
				<ContextChips
					repositories={repositories}
					repositoryBusy={repositoryBusy}
					removeRepository={removeRepository}
					skills={skills}
					unavailableSkills={unavailableSkills}
					removeSkill={removeSkill}
				/>
				{slash.list}
				<textarea
					{...slash.props}
					ref={composer}
					id="chat-message"
					aria-label="Message the project assistant"
					value={draft}
					onChange={(event) => onDraftChange(event.target.value)}
					rows={home ? 2 : 1}
					maxLength={CHAT_LIMITS.messageCharacters}
					placeholder={queueing ? 'Queue the next message…' : 'What can I help you with?'}
					className="max-h-36 min-h-7 w-full min-w-0 resize-none bg-transparent py-1 text-sm leading-6 outline-none placeholder:text-muted-foreground"
					onKeyDown={(event) => {
						if (slash.handleKey(event)) return;
						if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
							event.preventDefault();
							onSubmit();
						}
					}}
				/>
				<div className="flex items-center justify-between gap-3 @max-md/composer:grid @max-md/composer:grid-cols-[auto_auto_minmax(0,1fr)_auto] @max-md/composer:gap-1">
					<div className="flex min-w-0 items-center gap-2 @max-md/composer:contents">
						<IconButton
							type="button"
							label="Attach files"
							tooltip={attachmentLimitMessage}
							isDisabled={reading}
							onPress={() => picker.current?.click()}
							className="size-8 shrink-0 rounded-full p-0 max-md:size-11"
						>
							<Paperclip className="size-4" />
						</IconButton>
						<DropdownMenu
							triggerRef={addContextRef}
							label="Add context"
							placement="top start"
							icon={<Plus className="size-5" aria-hidden />}
							triggerClassName="size-8 shrink-0 rounded-full max-md:size-11"
							options={[
								...pickerOptions(repositoryBusy || repositories.length >= CHAT_LIMITS.repositories),
								{
									id: 'notebook',
									isDisabled: notebookDisabled,
									label: notebookOpen ? 'Hide notebook pane' : 'Open notebook beside chat',
									icon: Notebook,
								},
							]}
							onAction={(id) => {
								if (id === 'mcp' || id === 'skills' || id === 'github') onOpenPicker(id);
								if (id === 'notebook') onToggleNotebook();
							}}
						/>
						{modelPicker && (
							<DropdownMenu
								label={`Chat model: ${modelPicker.model}`}
								triggerLabel={modelPicker.model}
								selectedKey={modelPicker.model}
								triggerClassName="max-w-80 shrink rounded-full @max-md/composer:order-first @max-md/composer:col-span-full @max-md/composer:max-w-full @max-md/composer:justify-start"
								placement={home ? 'bottom start' : 'top start'}
								options={modelPicker.models.map((id, index) => ({
									id,
									label: (
										<>
											<span className="max-w-[min(55vw,24rem)] wrap-anywhere">{id}</span>
											{index === 0 && (
												<span className="text-xs text-muted-foreground">Default</span>
											)}
											{id === modelPicker.model && (
												<Check className="ml-auto size-4 shrink-0" aria-hidden />
											)}
										</>
									),
								}))}
								onAction={modelPicker.setModel}
							/>
						)}
						{notebookTitle ? (
							<Button
								type="button"
								variant="ghost"
								size="sm"
								isDisabled={notebookDisabled}
								onPress={onToggleNotebook}
								aria-label={`${notebookOpen ? 'Hide' : 'Show'} notebook ${notebookTitle}`}
								aria-pressed={notebookOpen}
								className="min-w-0 gap-1.5 rounded-full bg-muted/60 font-normal"
							>
								<Notebook className="size-3.5 shrink-0" aria-hidden />
								<span className="truncate" title={notebookTitle}>
									{notebookTitle}
								</span>
							</Button>
						) : null}
					</div>
					<div className="flex shrink-0 items-center gap-1 @max-md/composer:col-start-4">
						{onStop ? (
							<Button
								type="button"
								variant="unstyled"
								onPress={onStop}
								aria-label="Stop response"
								className="flex size-8 max-md:size-11 shrink-0 items-center justify-center rounded-full text-destructive outline-none hover:bg-destructive/10 focus-visible:ring-2 focus-visible:ring-ring"
							>
								<Square className="size-4 fill-current" aria-hidden />
							</Button>
						) : null}
						{!onStop || hasMessage ? (
							<Button
								type="submit"
								variant="unstyled"
								isDisabled={!hasMessage || !canSubmit}
								aria-label={queueing ? 'Queue message' : 'Send message'}
								className="flex size-8 max-md:size-11 shrink-0 items-center justify-center rounded-full bg-foreground text-background outline-none hover:bg-foreground/80 focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-35"
							>
								{queueing ? (
									<ListPlus className="size-5" aria-hidden />
								) : (
									<ArrowUp className="size-5" aria-hidden />
								)}
							</Button>
						) : null}
					</div>
				</div>
			</form>
			<div className="mt-2 flex flex-wrap items-center justify-center gap-x-3 gap-y-1 text-[11px] text-muted-foreground">
				<span>
					{queueing
						? 'Enter to queue · stop ends the current response'
						: '/ for skills · Enter to send · Shift + Enter for a new line'}
				</span>
			</div>
		</div>
	);
}
