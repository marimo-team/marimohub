import { describe, it, expect, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { installMatchMedia, setupUser } from '@/test/render';
import { MoreHorizontal } from 'lucide-react';
import { DropdownMenu } from './DropdownMenu';

function setup(onAction = vi.fn()) {
	render(
		<DropdownMenu
			label="Notebook actions"
			icon={<MoreHorizontal />}
			groups={[
				[
					{ id: 'download-file', label: 'Download notebook file' },
					{ id: 'disabled', label: 'Unavailable action', isDisabled: true },
				],
				[{ id: 'hidden', label: 'Hidden', can: false }],
				[{ id: 'delete', label: 'Delete', danger: true }],
			]}
			onAction={onAction}
		/>,
	);
	return { onAction };
}

describe('DropdownMenu', () => {
	it('keeps the menu closed until the trigger is pressed', () => {
		setup();
		expect(screen.getByRole('button', { name: 'Notebook actions' })).toBeInTheDocument();
		expect(screen.queryByRole('menuitem', { name: 'Delete' })).not.toBeInTheDocument();
	});

	it('opens the menu and fires onAction with the chosen item id', async () => {
		const user = setupUser();
		const { onAction } = setup();

		await user.click(screen.getByRole('button', { name: 'Notebook actions' }));
		await user.click(screen.getByRole('menuitem', { name: 'Download notebook file' }));

		expect(onAction).toHaveBeenCalledExactlyOnceWith('download-file');
	});

	it('opens a submenu with the keyboard and dispatches only the chosen action', async () => {
		const user = setupUser();
		installMatchMedia();
		const onAction = vi.fn();
		render(
			<DropdownMenu
				label="Actions"
				options={[
					{ id: 'download', label: 'Download', submenu: [{ id: 'file', label: 'Notebook file' }] },
				]}
				onAction={onAction}
			/>,
		);
		await user.tab();
		await user.keyboard('{Enter}{ArrowRight}');
		expect(await screen.findByRole('menuitem', { name: 'Notebook file' })).toHaveFocus();
		await user.keyboard('{ArrowLeft}');
		expect(screen.getByRole('menuitem', { name: 'Download' })).toHaveFocus();
		await user.keyboard('{ArrowRight}{Enter}');
		expect(onAction).toHaveBeenCalledExactlyOnceWith('file');
		expect(screen.queryByRole('menu')).toBeNull();
	});

	it('renders separators before grouped options', async () => {
		const user = setupUser();
		setup();

		await user.click(screen.getByRole('button', { name: 'Notebook actions' }));

		expect(screen.queryByRole('menuitem', { name: 'Hidden' })).toBeNull();
		const separator = screen.getByRole('separator');
		const deleteItem = screen.getByRole('menuitem', { name: 'Delete' });
		expect(separator.nextElementSibling).toBe(deleteItem);
	});

	it('replaces an open menu with its fallback when access is withdrawn', async () => {
		const user = setupUser();
		const menu = (can: boolean | undefined) => (
			<DropdownMenu
				label="Notebook actions"
				options={[{ id: 'rename', label: 'Rename', can }]}
				emptyFallback={<span>Forecast</span>}
				onAction={vi.fn()}
			/>
		);
		const { rerender } = render(menu(true));
		await user.click(screen.getByRole('button', { name: 'Notebook actions' }));
		expect(screen.getByRole('menuitem', { name: 'Rename' })).toBeVisible();

		rerender(menu(undefined));
		expect(screen.getByText('Forecast')).toBeVisible();
		expect(screen.queryByRole('button', { name: 'Notebook actions' })).toBeNull();
		expect(screen.queryByRole('menu')).toBeNull();
	});

	it('does not fire actions for disabled items', async () => {
		const user = setupUser();
		const { onAction } = setup();

		await user.click(screen.getByRole('button', { name: 'Notebook actions' }));
		const item = screen.getByRole('menuitem', { name: 'Unavailable action' });
		expect(item).toHaveAttribute('aria-disabled', 'true');
		await user.click(item);

		expect(onAction).not.toHaveBeenCalled();
	});
});

describe('DropdownMenu presentation props', () => {
	it('renders an href option as a link', async () => {
		const user = setupUser();
		render(
			<DropdownMenu
				label="Notebook menu"
				icon={<MoreHorizontal />}
				options={[{ id: 'jobs', label: 'Jobs & schedules', href: '/jobs' }]}
				onAction={vi.fn()}
			/>,
		);

		await user.click(screen.getByRole('button', { name: 'Notebook menu' }));

		const item = screen.getByRole('menuitem', { name: 'Jobs & schedules' });
		expect(item.tagName).toBe('A');
		expect(item).toHaveAttribute('href', '/jobs');
	});

	it('renders the header above the items', async () => {
		const user = setupUser();
		render(
			<DropdownMenu
				label="Notebook menu"
				icon={<MoreHorizontal />}
				header={<span>Created by Ada</span>}
				options={[{ id: 'rename', label: 'Rename' }]}
				onAction={vi.fn()}
			/>,
		);

		await user.click(screen.getByRole('button', { name: 'Notebook menu' }));

		const header = screen.getByText('Created by Ada');
		const menu = screen.getByRole('menu');
		expect(header.compareDocumentPosition(menu) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
		expect(menu).not.toContainElement(header);
	});

	it('keeps the compact trigger for icon-only callers', () => {
		setup();
		const trigger = screen.getByRole('button', { name: 'Notebook actions' });
		expect(trigger).toHaveClass('size-7');
		expect(trigger).not.toHaveClass('h-8', 'w-auto');
	});

	it('renders a labelled trigger with a mobile icon', () => {
		render(
			<DropdownMenu
				label="Open"
				triggerLabel="Open"
				mobileIcon={<svg data-testid="mobile-icon" />}
				options={[{ id: 'static', label: 'View static outputs' }]}
				onAction={vi.fn()}
			/>,
		);

		const trigger = screen.getByRole('button', { name: 'Open' });
		expect(trigger).toHaveClass('h-8', 'w-auto');
		expect(screen.getByText('Open')).toHaveClass('max-md:hidden');
		expect(screen.getByTestId('mobile-icon').parentElement).toHaveClass('md:hidden');
	});
});
