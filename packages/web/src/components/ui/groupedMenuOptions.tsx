import type { LucideIcon } from 'lucide-react';
import type { DropdownMenuOption } from './DropdownMenu';

export type MenuAction = Omit<DropdownMenuOption, 'icon' | 'separatorBefore'> & {
	icon: LucideIcon;
	iconClassName?: string;
	can?: boolean;
};

export function groupedMenuOptions(
	iconClassName: string,
	...groups: MenuAction[][]
): DropdownMenuOption[] {
	const options: DropdownMenuOption[] = [];
	for (const group of groups) {
		let separatorBefore = options.length > 0;
		for (const action of group) {
			if (action.can === false) continue;
			options.push({
				...action,
				icon: <action.icon className={action.iconClassName ?? iconClassName} />,
				separatorBefore,
			});
			separatorBefore = false;
		}
	}
	return options;
}
