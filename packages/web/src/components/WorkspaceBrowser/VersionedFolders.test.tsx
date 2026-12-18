import { afterEach, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { setupUser } from '@/test/render';
import { VersionedFolders } from './VersionedFolders';

afterEach(() => vi.unstubAllGlobals());
it('requires an explicit preview for each folder before sharing future files', async () => {
	const user = setupUser();
	const patches: unknown[] = [];
	const json = (data: unknown) => Response.json({ success: true, data });
	vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
		if (init?.method === 'PATCH') {
			patches.push(JSON.parse(String(init.body)));
			return json({ id: 'nb' });
		}
		if (String(input).includes('version-preview'))
			return json({ versioned_paths: ['old'], files: ['studio/.owners/view.json'] });
		return json({ source: { type: 'local', versioned_paths: ['old'] } });
	});
	render(
		<QueryClientProvider client={new QueryClient()}>
			<VersionedFolders projectId="project" notebookId="nb" />
		</QueryClientProvider>,
	);
	await user.click(await screen.findByText('Versioned folders'));
	await user.click(screen.getByText('Preview files'));
	expect(await screen.findByText('studio/.owners/view.json')).toBeInTheDocument();
	expect(screen.getByText(/Anyone who can read/)).toBeInTheDocument();
	const folder = screen.getByLabelText('Workspace folder');
	await user.clear(folder);
	expect(screen.queryByText('Include in versions and duplicates')).toBeNull();
	expect(patches).toEqual([]);
	await user.type(folder, 'studio/');
	await user.click(screen.getByText('Preview files'));
	await user.click(await screen.findByText('Include in versions and duplicates'));
	await waitFor(() => expect(patches).toEqual([{ versioned_paths: ['old', 'studio'] }]));
});
