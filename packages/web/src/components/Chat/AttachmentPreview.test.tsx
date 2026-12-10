import { afterEach, expect, it, vi } from 'vitest';
import { screen } from '@testing-library/react';
import { renderWithClient, setupUser } from '@/test/render';
import { AttachmentPreview } from './AttachmentPreview';

afterEach(() => vi.unstubAllGlobals());

it('retries a failed CSV preview on reopen and preserves quoted commas', async () => {
	const fetch = vi
		.fn()
		.mockResolvedValueOnce(new Response(null, { status: 503 }))
		.mockResolvedValueOnce(new Response('city,orders\n"Portland, OR",42'));
	vi.stubGlobal('fetch', fetch);
	const user = setupUser();
	renderWithClient(
		<AttachmentPreview name="orders.csv" mediaType="text/csv" url="/files/orders" />,
	);
	await user.click(screen.getByRole('button', { name: 'Preview orders.csv' }));
	expect(await screen.findByRole('alert')).toHaveTextContent('Could not load the preview');
	await user.click(screen.getByRole('button', { name: 'Close' }));
	await user.click(screen.getByRole('button', { name: 'Preview orders.csv' }));
	expect(await screen.findByRole('cell', { name: 'Portland, OR' })).toBeVisible();
	expect(fetch).toHaveBeenCalledTimes(2);
});
