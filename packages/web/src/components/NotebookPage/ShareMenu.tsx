import { useDisclosure } from '@/hooks/useDisclosure';
import type { AppLinksDialogProps } from './AppLinksDialog';
import { lazyDialog } from '@/components/ui/lazyDialog';
import { Copy, Link, Share2 } from 'lucide-react';
import { useLocation } from 'react-router-dom';
import { toast } from 'sonner';
import { DropdownMenu } from '@/components/ui/DropdownMenu';
import type { DropdownMenuOption } from '@/components/ui/DropdownMenu';
import { useCopyToClipboard } from '@/hooks/useCopyToClipboard';
import { withBasePath } from '@/lib/basePath';
import { shareableNotebookQuery } from '@/lib/notebookUrls';

const AppLinksDialog = lazyDialog<AppLinksDialogProps & { isOpen: boolean }>(async () => {
	const module = await import('./AppLinksDialog');
	return { default: module.AppLinksDialog };
});

const emptyOptions: DropdownMenuOption[] = [];

export function ShareUrlMenu({
	label,
	successMessage,
	options = emptyOptions,
	onAction,
	showLabel = false,
}: {
	showLabel?: boolean;
	label: string;
	successMessage: string;
	options?: DropdownMenuOption[];
	onAction?: (action: string) => void;
}) {
	const location = useLocation();
	const { copy } = useCopyToClipboard();
	return (
		<DropdownMenu
			label={label}
			triggerLabel={showLabel ? 'Share' : undefined}
			mobileIcon={showLabel ? <Share2 className="size-4" /> : undefined}
			icon={showLabel ? undefined : <Share2 className="size-3.5" />}
			triggerClassName={
				showLabel
					? 'border border-input'
					: 'h-[26px] w-7 rounded-md border border-input hover:border-primary hover:bg-transparent hover:text-primary max-md:h-11 max-md:w-11'
			}
			itemIconClassName="size-3.5"
			groups={[options, [{ id: 'copy-url', label: 'Copy URL', icon: Copy }]]}
			onAction={(action) => {
				if (action !== 'copy-url') {
					onAction?.(action);
					return;
				}
				const url = new URL(withBasePath(location.pathname), window.location.origin);
				url.search = shareableNotebookQuery(location.search).toString();
				void copy(url.toString()).then((copied) => copied && toast.success(successMessage));
			}}
		/>
	);
}

interface ShareMenuProps {
	projectId: string;
	notebookId: string;
	canManageLinks?: boolean;
	isApp?: boolean;
}

export function ShareMenu({
	projectId,
	notebookId,
	canManageLinks = false,
	isApp = false,
}: ShareMenuProps) {
	const links = useDisclosure();
	const location = useLocation();

	return (
		<>
			<ShareUrlMenu
				showLabel
				label={isApp ? 'Share app' : 'Share notebook'}
				successMessage={isApp ? 'App URL copied' : 'Notebook URL copied'}
				options={[{ id: 'app-links', label: 'App links', icon: Link }]}
				onAction={(action) => {
					if (action === 'app-links') links.open();
				}}
			/>
			{links.isOpen && (
				<AppLinksDialog
					isOpen
					projectId={projectId}
					notebookId={notebookId}
					canManage={canManageLinks}
					search={location.search}
					onClose={links.close}
				/>
			)}
		</>
	);
}
