import { expect, it, vi } from 'vitest';
import { screen, waitFor } from '@testing-library/react';
import { jsonError, jsonOk } from '@/test/render';
import { setup, installChatPageHooks, record, saved, textbox } from './ChatPage.testWorld';

installChatPageHooks();
const repository = 'https://github.com/team/analytics';
const commit = 'a'.repeat(40);
const pin = { repository, ref: commit, paths: [{ path: 'src/sales.py', type: 'file' }] };

async function open(user: ReturnType<typeof setup>['user']) {
	await user.click(await screen.findByRole('button', { name: 'Add context' }));
	await user.click(screen.getByRole('menuitem', { name: 'GitHub repository' }));
}

const githubResponse = () => jsonOk({ enabled: true, account: { connected: true, login: 'ada' } });

function withMainBranch() {
	return vi
		.fn()
		.mockReturnValueOnce(
			jsonOk({ repository, branches: [{ label: 'main', value: 'main', commit }], next_page: null }),
		);
}

async function browseMain(user: ReturnType<typeof setup>['user']) {
	await open(user);
	await user.type(await screen.findByRole('textbox', { name: 'Repository' }), 'team/analytics');
	await user.click(screen.getByRole('button', { name: 'Browse' }));
	await user.click(await screen.findByRole('button', { name: /main/ }));
}

it('pins a browsed file by commit, preserves the draft and removes the saved chip', async () => {
	const repositoryResponse = withMainBranch()
		.mockReturnValueOnce(
			jsonOk({
				repository,
				commit,
				path: '',
				entries: [{ name: 'src', type: 'directory' }],
				next_page: null,
			}),
		)
		.mockReturnValueOnce(
			jsonOk({
				repository,
				commit,
				path: 'src',
				entries: [
					{ name: 'sales.py', type: 'file' },
					{ name: 'link', type: 'symlink' },
				],
				next_page: null,
			}),
		);
	const attached = { ...record, context: { ...record.context, repositories: [pin] } };
	const { user, writes } = setup({
		githubResponse,
		repositoryResponse,
		createResponse: Promise.resolve(jsonOk({ conversation: attached })),
		detailResponse: () => jsonOk({ conversation: attached }),
		patchResponse: () => jsonOk({ conversation: record }),
	});
	await user.type(
		await screen.findByRole('textbox', { name: 'Message the project assistant' }),
		'Explain sales',
	);
	await browseMain(user);
	await user.click(await screen.findByRole('button', { name: 'src' }));
	await user.click(await screen.findByRole('checkbox', { name: 'Select src/sales.py' }));
	expect(screen.getByRole('checkbox', { name: 'Select src/link' })).toBeDisabled();
	expect(repositoryResponse).toHaveBeenLastCalledWith({
		repository,
		selection: { operation: 'directory', commit, path: 'src', page: 1 },
	});
	await user.click(screen.getByRole('button', { name: 'Pin 1 path' }));
	const chip = await screen.findByRole('button', { name: /Remove repository team\/analytics/ });
	expect(writes[0].body).toEqual({
		context: { repositories: [{ ...pin, paths: [{ ...pin.paths[0], page: 1 }] }] },
	});
	expect(screen.getByTestId('location')).toHaveTextContent(saved);
	expect(textbox()).toHaveValue('Explain sales');
	await user.click(chip);
	await waitFor(() =>
		expect(writes.at(-1)?.body).toEqual({
			context_version: record.context_version,
			context: { repositories: [] },
		}),
	);
	await waitFor(() =>
		expect(screen.queryByRole('button', { name: /Remove repository/ })).toBeNull(),
	);
});

it('offers account connection before attempting to browse', async () => {
	const { user } = setup({ githubResponse: () => jsonOk({ enabled: true, account: null }) });
	await open(user);
	expect(await screen.findByRole('link', { name: 'Connect your GitHub account' })).toHaveAttribute(
		'href',
		'/account/github',
	);
});

it('pins the entire repository by full SHA and surfaces incomplete listings', async () => {
	const repositoryResponse = vi.fn(() =>
		jsonOk({ repository, commit, path: '', entries: [], next_page: null, truncated: true }),
	);
	const { user, writes } = setup({
		route: saved,
		githubResponse,
		repositoryResponse,
	});
	await screen.findByText('Persisted project findings');
	await open(user);
	await user.type(await screen.findByRole('textbox', { name: 'Repository' }), 'team/analytics');
	repositoryResponse.mockImplementationOnce(() =>
		jsonOk({ repository, branches: [], next_page: null }),
	);
	await user.click(screen.getByRole('button', { name: 'Browse' }));
	await user.type(await screen.findByRole('textbox', { name: 'Branch or commit' }), commit);
	await user.click(screen.getByRole('button', { name: 'Browse' }));
	expect(await screen.findByText('This directory listing is incomplete.')).toBeVisible();
	expect(repositoryResponse).toHaveBeenLastCalledWith({
		repository,
		selection: { operation: 'directory', commit, path: '', page: 1 },
	});
	await user.click(screen.getByRole('button', { name: 'Pin entire repository' }));
	await waitFor(() =>
		expect(writes.at(-1)).toMatchObject({
			method: 'PATCH',
			body: {
				context_version: record.context_version,
				context: { repositories: [{ repository, ref: commit, paths: [] }] },
			},
		}),
	);
});

it('keeps paths from multiple pages for retry without exposing a failed save diagnostic', async () => {
	const repositoryResponse = withMainBranch()
		.mockReturnValueOnce(
			jsonOk({
				repository,
				commit,
				path: '',
				entries: [{ name: 'src', type: 'directory' }],
				next_page: 2,
			}),
		)
		.mockReturnValueOnce(
			jsonOk({
				repository,
				commit,
				path: '',
				entries: [{ name: 'README', type: 'file' }],
				next_page: null,
			}),
		);
	const paths = [
		{ path: 'src', type: 'directory' },
		{ path: 'README', type: 'file' },
	];
	const attached = {
		...record,
		context: { ...record.context, repositories: [{ repository, ref: commit, paths }] },
	};
	const { user, writes } = setup({
		route: saved,
		githubResponse,
		repositoryResponse,
		patchResponse: vi
			.fn()
			.mockReturnValueOnce(jsonError('FORBIDDEN', 'private diagnostic', 403))
			.mockReturnValueOnce(jsonOk({ conversation: attached })),
	});
	await screen.findByText('Persisted project findings');
	await browseMain(user);
	await user.click(await screen.findByRole('checkbox', { name: 'Select src' }));
	await user.click(screen.getByRole('button', { name: 'Next' }));
	await user.click(await screen.findByRole('checkbox', { name: 'Select README' }));
	await user.click(screen.getByRole('button', { name: 'Pin 2 paths' }));
	expect(await screen.findByRole('alert')).toHaveTextContent('Could not pin');
	expect(document.body).not.toHaveTextContent('private diagnostic');
	await user.click(screen.getByRole('button', { name: 'Pin 2 paths' }));
	await screen.findByRole('button', { name: /Remove repository/ });
	expect(writes.at(-1)?.body).toEqual({
		context_version: record.context_version,
		context: {
			repositories: [
				{
					repository,
					ref: commit,
					paths: paths.map((entry, i) => ({ ...entry, page: i + 1 })),
				},
			],
		},
	});
});

it('keeps depth-32 files selectable and disables entering or pinning a deeper folder', async () => {
	const path = Array(32).fill('d').join('/');
	const repositoryResponse = withMainBranch().mockReturnValueOnce(
		jsonOk({
			repository,
			commit,
			path,
			entries: [
				{ name: 'child', type: 'directory' },
				{ name: 'app.py', type: 'file' },
			],
			next_page: null,
		}),
	);
	const { user } = setup({
		githubResponse,
		repositoryResponse,
	});
	await browseMain(user);
	expect(await screen.findByRole('checkbox', { name: `Select ${path}/child` })).toBeDisabled();
	expect(screen.getByRole('button', { name: 'child' })).toBeDisabled();
	await user.click(screen.getByRole('checkbox', { name: `Select ${path}/app.py` }));
	expect(screen.getByRole('button', { name: 'Pin 1 path' })).toBeEnabled();
});
