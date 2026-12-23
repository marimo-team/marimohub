import type { ReactNode } from 'react';
import { CalendarClock, CalendarPlus, GitBranch, Image, Pencil, Tags } from 'lucide-react';
import { useHref, useNavigate } from 'react-router-dom';
import { RouterProvider } from 'react-aria-components';
import { GitSourceDetails } from '@/components/Notebook/GitSourcePopover';
import { Button } from '@/components/ui/Button';
import { DialogModal } from '@/components/ui/Dialog';
import { DropdownMenu } from '@/components/ui/DropdownMenu';
import type { DropdownMenuOption } from '@/components/ui/DropdownMenu';
import { Tooltip } from '@/components/ui/Tooltip';
import { useDisclosure } from '@/hooks/useDisclosure';

// `useHref` applies the router basename to rendered anchors, so modifier-click,
// open in new tab and copy link work on base-path deployments. Kept in its own
// component because passing a hook as a value opts it out of the React Compiler.
function RouterLinks({
	navigate,
	children,
}: {
	navigate: (href: string) => void;
	children: ReactNode;
}) {
	return (
		<RouterProvider navigate={navigate} useHref={useHref}>
			{children}
		</RouterProvider>
	);
}

interface NotebookMenuProps {
	projectId: string;
	notebookId: string;
	title: string;
	author?: ReactNode;
	gitSource?: { repo: string; branch: string };
	canSync: boolean;
	showJobs: boolean;
	showPreviews?: boolean;
	onNewJob?: () => void;
	onEditTags?: () => void;
	onRename?: () => void;
	onEditThumbnail?: () => void;
}

export function NotebookMenu({
	projectId,
	notebookId,
	title,
	author,
	gitSource,
	canSync,
	showJobs,
	showPreviews = false,
	onRename,
	onNewJob,
	onEditTags,
	onEditThumbnail,
}: NotebookMenuProps) {
	const navigate = useNavigate();
	const source = useDisclosure();
	const path = `/projects/${projectId}/notebooks/${notebookId}`;
	const groups: DropdownMenuOption[][] = [
		[
			{
				id: 'previews',
				can: showPreviews,
				label: 'Previews',
				href: `${path}/previews`,
				icon: GitBranch,
			},
			{ id: 'rename', can: !!onRename, label: 'Rename notebook…', icon: Pencil },
			{ id: 'tags', can: !!onEditTags, label: 'Edit tags…', icon: Tags },
			{
				id: 'new-job',
				can: showJobs && !!onNewJob,
				label: 'New job…',
				icon: CalendarPlus,
			},
			{
				id: 'jobs',
				can: showJobs,
				label: 'Jobs & schedules',
				href: `${path}/jobs`,
				icon: CalendarClock,
			},
			{ id: 'thumbnail', can: !!onEditThumbnail, label: 'Edit thumbnail…', icon: Image },
		],
		[{ id: 'source', can: !!gitSource, label: 'Git source details…', icon: GitBranch }],
	];

	return (
		<>
			<RouterLinks navigate={(href) => void navigate(href, { state: { title } })}>
				<DropdownMenu
					label={`${title} — notebook menu`}
					tooltip={title}
					emptyFallback={<span className="truncate text-[13px] font-medium">{title}</span>}
					triggerLabel={title}
					triggerClassName="max-w-full shrink justify-start gap-1.5 text-[13px] font-medium text-foreground"
					header={
						<div className="max-w-xs break-words">
							<div className="font-medium">{title}</div>
							{author && (
								<div className="mt-1 flex items-center gap-1 text-muted-foreground">
									Created by {author}
								</div>
							)}
						</div>
					}
					itemIconClassName="size-3.5"
					groups={groups}
					onAction={(action) => {
						if (action === 'new-job') onNewJob?.();
						else if (action === 'rename') onRename?.();
						else if (action === 'tags') onEditTags?.();
						else if (action === 'thumbnail') onEditThumbnail?.();
						else if (action === 'source') source.open();
					}}
				/>
			</RouterLinks>
			{gitSource && (
				<Tooltip content={`${gitSource.repo} · ${gitSource.branch} — Git source details`}>
					<Button
						variant="unstyled"
						aria-label={`Git branch ${gitSource.branch} — details`}
						className="flex h-8 max-w-40 shrink-0 items-center gap-1.5 rounded-md border border-input px-2 text-xs text-muted-foreground outline-none hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring max-md:hidden"
						onPress={source.open}
					>
						<GitBranch className="size-3.5 shrink-0" />
						<span className="truncate">{gitSource.branch}</span>
					</Button>
				</Tooltip>
			)}
			{gitSource && source.isOpen && (
				<DialogModal isOpen onClose={source.close} title="Git source details" width="sm">
					<GitSourceDetails projectId={projectId} notebookId={notebookId} canSync={canSync} />
				</DialogModal>
			)}
		</>
	);
}
