import type { ReactNode, Ref } from 'react';
import {
	MenuTrigger,
	Button,
	Popover,
	Menu,
	MenuItem,
	Separator,
	SubmenuTrigger,
} from 'react-aria-components';
import type { PopoverProps } from 'react-aria-components';
import type { LucideIcon } from 'lucide-react';
import { ChevronDown, ChevronRight } from 'lucide-react';
import { useIsMobile } from '@/hooks/useMediaQuery';
import { Tooltip } from './Tooltip';
import { cn } from '@/lib/utils';

export interface DropdownMenuOption {
	/** Stable key passed back to `onAction`. */
	id: string;
	label: ReactNode;
	icon?: LucideIcon;
	submenu?: OptionGroup;
	iconClassName?: string;
	/** Omit for public actions. An explicitly supplied grant must be true. */
	can?: boolean | undefined;
	href?: string;
	target?: '_blank';
	isDisabled?: boolean;
	/** Render the item in the destructive style (e.g. Delete). */
	danger?: boolean;
}

type OptionGroup = readonly DropdownMenuOption[];

type MenuOptions =
	| { options: OptionGroup; groups?: never }
	| { groups: readonly OptionGroup[]; options?: never };

export type DropdownMenuProps = MenuOptions & {
	/** Accessible label for the trigger button. */
	label: string;
	/** Trigger icon, e.g. `<MoreHorizontal className="size-4" />`. */
	icon?: ReactNode;
	triggerLabel?: ReactNode;
	triggerRef?: Ref<HTMLButtonElement>;
	mobileIcon?: ReactNode;
	header?: ReactNode;
	tooltip?: string;
	/** Override the trigger button styling. */
	triggerClassName?: string;
	placement?: PopoverProps['placement'];
	isDisabled?: boolean;
	itemIconClassName?: string;
	selectedKey?: string;
	emptyFallback?: ReactNode;
	onAction: (key: string) => void;
};

const popoverClassName =
	'scrollable-overlay z-50 min-w-[200px] rounded-md border bg-popover text-popover-foreground shadow-lg entering:animate-in entering:fade-in-0 entering:zoom-in-95 exiting:animate-out exiting:fade-out-0 exiting:zoom-out-95';

function isAvailable(option: DropdownMenuOption): boolean {
	if ('can' in option && option.can !== true) return false;
	return option.submenu?.some(isAvailable) ?? true;
}

function SubmenuPopover({ children }: { children: ReactNode }) {
	const mobile = useIsMobile();
	return (
		<Popover className={popoverClassName} placement={mobile ? 'bottom end' : 'end top'} offset={2}>
			{children}
		</Popover>
	);
}

function MenuContent({
	groups,
	itemIconClassName,
	selectedKey,
	onAction,
}: {
	groups: readonly OptionGroup[];
	itemIconClassName: string;
	selectedKey?: string;
	onAction: DropdownMenuProps['onAction'];
}) {
	const items: ReactNode[] = [];
	for (const group of groups) {
		let needsSeparator = items.length > 0;
		for (const opt of group) {
			if (!isAvailable(opt)) continue;
			if (needsSeparator) {
				items.push(<Separator key={`separator:${opt.id}`} className="h-px bg-border" />);
				needsSeparator = false;
			}
			const item = (
				<MenuItem
					key={`item:${opt.id}`}
					id={opt.id}
					textValue={typeof opt.label === 'string' ? opt.label : undefined}
					href={opt.href}
					target={opt.target}
					rel={opt.target === '_blank' ? 'noopener noreferrer' : undefined}
					isDisabled={opt.isDisabled}
					className={cn(
						'flex cursor-pointer items-center gap-2 px-3 py-2 text-[13px] outline-none transition-colors data-[disabled]:cursor-default data-[disabled]:opacity-50 max-md:min-h-11',
						opt.danger
							? 'text-destructive focus:bg-destructive/10'
							: 'text-popover-foreground focus:bg-muted data-[open]:bg-muted',
					)}
				>
					{opt.icon && <opt.icon className={opt.iconClassName ?? itemIconClassName} aria-hidden />}
					{opt.label}
					{opt.submenu && (
						<ChevronRight
							className="ml-auto size-4 text-muted-foreground max-md:rotate-90 md:rtl:rotate-180"
							aria-hidden
						/>
					)}
				</MenuItem>
			);
			items.push(
				opt.submenu ? (
					<SubmenuTrigger key={opt.id}>
						{item}
						<SubmenuPopover>
							<MenuContent
								groups={[opt.submenu]}
								itemIconClassName={itemIconClassName}
								onAction={onAction}
							/>
						</SubmenuPopover>
					</SubmenuTrigger>
				) : (
					item
				),
			);
		}
	}
	return (
		<Menu
			className="outline-none"
			selectionMode={selectedKey === undefined ? 'none' : 'single'}
			selectedKeys={selectedKey === undefined ? undefined : [selectedKey]}
			disallowEmptySelection={selectedKey !== undefined}
			onAction={(key) => onAction(String(key))}
		>
			{items}
		</Menu>
	);
}

/**
 * A small menu built on react-aria-components, mirroring the popover/menu
 * styling used by the header user menu. The popover is portaled, so item clicks
 * never bubble to an enclosing row.
 */
export function DropdownMenu({
	label,
	icon,
	triggerLabel,
	triggerRef,
	mobileIcon,
	header,
	tooltip,
	triggerClassName,
	placement = 'bottom end',
	isDisabled,
	options,
	groups,
	selectedKey,
	itemIconClassName = 'size-4',
	emptyFallback = null,
	onAction,
}: DropdownMenuProps) {
	const optionGroups = groups ?? [options];
	if (!optionGroups.some((group) => group.some(isAvailable))) return emptyFallback;

	const isLabeled = triggerLabel !== undefined;
	const button = (
		<Button
			ref={triggerRef}
			aria-label={label}
			isDisabled={isDisabled}
			className={cn(
				'flex size-7 items-center justify-center text-muted-foreground outline-none transition-colors hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring',
				isLabeled && 'h-8 w-auto min-w-0 shrink-0 gap-1 rounded-md px-2 text-xs max-md:min-h-11',
				mobileIcon && 'max-md:size-11 max-md:px-0',
				triggerClassName,
			)}
		>
			{icon}
			{mobileIcon && <span className="md:hidden">{mobileIcon}</span>}
			{isLabeled && (
				<>
					<span className={cn('truncate', mobileIcon && 'max-md:hidden')}>{triggerLabel}</span>
					<ChevronDown className={cn('size-3 shrink-0', mobileIcon && 'max-md:hidden')} />
				</>
			)}
		</Button>
	);
	return (
		<MenuTrigger>
			{tooltip ? (
				<Tooltip content={tooltip} className="break-words">
					{button}
				</Tooltip>
			) : (
				button
			)}
			<Popover placement={placement} className={popoverClassName}>
				{header && <div className="border-b px-3 py-2 text-xs">{header}</div>}
				<MenuContent
					groups={optionGroups}
					itemIconClassName={itemIconClassName}
					selectedKey={selectedKey}
					onAction={onAction}
				/>
			</Popover>
		</MenuTrigger>
	);
}
