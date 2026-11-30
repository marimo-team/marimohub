import { expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { RouterProvider } from 'react-router-dom';
import { createAppRouter } from './appRouter';

vi.mock('./App', () => ({
	default: () => {
		throw new Error('Private failure details');
	},
}));

it('shows a recoverable root-route fallback without exposing the exception', async () => {
	const error = vi.spyOn(console, 'error').mockImplementation(() => {});
	const router = createAppRouter();
	try {
		render(<RouterProvider router={router} />);
		expect(await screen.findByRole('alert')).toHaveTextContent('Unable to load this page');
		expect(screen.getByRole('button', { name: 'Reload page' })).toBeEnabled();
		expect(screen.queryByText('Private failure details')).not.toBeInTheDocument();
	} finally {
		router.dispose();
		error.mockRestore();
	}
});
