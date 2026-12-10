import { useState } from 'react';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { createMemoryRouter, Link, RouterProvider } from 'react-router-dom';
import { beforeEach, expect, it, vi } from 'vitest';
import { installMatchMedia, setupUser } from '@/test/render';
import {
	IntegrationEditorGuard,
	useIntegrationDirty,
	useIntegrationGuard,
} from './IntegrationEditorGuard';

beforeEach(() => installMatchMedia(false));

const noop = () => {};

function Form({ onClose = noop }: { onClose?: () => void }) {
	const [value, setValue] = useState('');
	const [saved, setSaved] = useState('');
	const guard = useIntegrationGuard();
	useIntegrationDirty(value !== saved);
	return (
		<>
			<input aria-label="Draft" value={value} onChange={(event) => setValue(event.target.value)} />
			<button type="button" onClick={() => guard.requestLeave(onClose)}>
				Close editor
			</button>
			<button
				type="button"
				onClick={() => {
					setSaved(value);
					guard.reset();
				}}
			>
				Save
			</button>
		</>
	);
}

it('confirms dismissal, keeps edits on cancel, and clears reload protection after save', async () => {
	const user = setupUser();
	const close = vi.fn();
	render(
		<IntegrationEditorGuard>
			<Form onClose={close} />
		</IntegrationEditorGuard>,
	);
	await user.click(screen.getByRole('button', { name: 'Close editor' }));
	expect(close).toHaveBeenCalledOnce();
	await user.type(screen.getByRole('textbox'), 'draft');
	const unload = new Event('beforeunload', { cancelable: true });
	window.dispatchEvent(unload);
	expect(unload.defaultPrevented).toBe(true);
	await user.click(screen.getByRole('button', { name: 'Close editor' }));
	await user.click(screen.getByRole('button', { name: 'Cancel' }));
	expect(close).toHaveBeenCalledOnce();
	expect(screen.getByRole('textbox')).toHaveValue('draft');
	await user.click(screen.getByRole('button', { name: 'Save' }));
	const savedUnload = new Event('beforeunload', { cancelable: true });
	window.dispatchEvent(savedUnload);
	expect(savedUnload.defaultPrevented).toBe(false);
	await user.click(screen.getByRole('button', { name: 'Close editor' }));
	expect(close).toHaveBeenCalledTimes(2);
});

it('does not prompt after reverting edits and removes unload handlers on unmount', () => {
	const { unmount } = render(
		<IntegrationEditorGuard>
			<Form />
		</IntegrationEditorGuard>,
	);
	fireEvent.change(screen.getByRole('textbox'), { target: { value: 'draft' } });
	fireEvent.change(screen.getByRole('textbox'), { target: { value: '' } });
	const reverted = new Event('beforeunload', { cancelable: true });
	window.dispatchEvent(reverted);
	expect(reverted.defaultPrevented).toBe(false);
	fireEvent.change(screen.getByRole('textbox'), { target: { value: 'draft' } });
	unmount();
	const closed = new Event('beforeunload', { cancelable: true });
	window.dispatchEvent(closed);
	expect(closed.defaultPrevented).toBe(false);
});

it.each(['link', 'back'])(
	'blocks %s navigation until changes are discarded',
	async (navigation) => {
		const user = setupUser();
		const router = createMemoryRouter(
			[
				{
					path: '/edit',
					element: (
						<IntegrationEditorGuard>
							<Form />
							<Link to="/next">Next</Link>
						</IntegrationEditorGuard>
					),
				},
				{ path: '/next', element: <p>Next page</p> },
			],
			{ initialEntries: ['/next', '/edit'], initialIndex: 1 },
		);
		const { unmount } = render(<RouterProvider router={router} />);
		try {
			await user.type(screen.getByRole('textbox'), 'draft');
			const navigate = async () => {
				if (navigation === 'link') await user.click(screen.getByRole('link', { name: 'Next' }));
				else
					await act(async () => {
						await router.navigate(-1);
					});
			};
			await navigate();
			await user.click(await screen.findByRole('button', { name: 'Cancel' }));
			expect(router.state.location.pathname).toBe('/edit');
			expect(screen.getByRole('textbox')).toHaveValue('draft');
			await navigate();
			await user.click(await screen.findByRole('button', { name: 'Discard changes' }));
			expect(await screen.findByText('Next page')).toBeInTheDocument();
		} finally {
			unmount();
			router.dispose();
		}
	},
);
