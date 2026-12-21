import { screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { renderWithClient, setupUser } from '@/test/render';
import { S3FilePicker } from './S3FilePicker';
import { S3SelectionAction } from './S3SelectionAction';

afterEach(() => vi.unstubAllGlobals());

const object = (key: string) => ({ kind: 'object', name: key.split('/').at(-1), key, etag: 'abc' });
const folder = (key: string) => ({ kind: 'prefix', name: key.split('/').at(-2), key });
const page = (items: unknown[], next_cursor: string | null = null) =>
	Response.json({
		success: true,
		data: { items, next_cursor, complete: next_cursor === null, scanned: items.length },
	});
const denied = () =>
	Response.json(
		{ success: false, error: { code: 'FORBIDDEN', message: 'Listing denied' } },
		{ status: 403 },
	);
const button = (name: string) => screen.findByRole('button', { name });
const props = { projectId: 'project', integrationId: 'store', searchAvailable: true };

function setup(handler: (url: URL, signal?: AbortSignal | null) => Response | Promise<Response>) {
	const user = setupUser();
	const fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
		const url = new URL(String(input), window.location.origin);
		if (url.pathname.endsWith('/objects/buckets')) return page([{ name: 'lake' }]);
		return handler(url, init?.signal);
	});
	vi.stubGlobal('fetch', fetch);
	const onSelect = vi.fn();
	renderWithClient(<S3FilePicker {...props} onSelect={onSelect} />);
	const click = async (name: string) => user.click(await button(name));
	return { user, click, fetch, onSelect };
}

it('waits for interaction, filters eligibility, pages, supports keyboard selection and hands off all exact keys', async () => {
	const { user, click, fetch, onSelect } = setup(({ searchParams }) =>
		searchParams.has('cursor')
			? page([object('b.csv')])
			: page([object('photo.jpg'), object('*.csv'), object('a.csv'), object('other.tsv')], 'more'),
	);
	expect(fetch).not.toHaveBeenCalled();
	await click('Browse S3 files');
	await click('lake');
	await click('a.csv');
	expect(screen.queryByText('photo.jpg')).not.toBeInTheDocument();
	expect(screen.queryByText('*.csv')).not.toBeInTheDocument();
	await user.keyboard('{ArrowDown}{Enter}');
	expect(await screen.findByText(/Select only CSV/)).toBeInTheDocument();
	await click('other.tsv');
	await click('Load more');
	await click('b.csv');
	expect(onSelect).not.toHaveBeenCalled();
	await click('Query selected files');
	expect(onSelect).toHaveBeenCalledWith(expect.objectContaining({ keys: ['a.csv', 'b.csv'] }));
	expect(fetch).toHaveBeenCalledTimes(3);
});

it('hides invalid prefixes and keeps the selection when navigating up', async () => {
	const { click, onSelect } = setup(({ searchParams }) =>
		searchParams.has('prefix')
			? page([
					{ ...folder('data//'), name: 'empty' },
					folder('data/../'),
					folder('data/*/'),
					object('data/b.csv'),
				])
			: page([object('a.csv'), folder('data/')]),
	);
	await click('Browse S3 files');
	await click('lake');
	await click('a.csv');
	await click('data');
	await click('b.csv');
	for (const name of ['empty', '..', '*'])
		expect(screen.queryByRole('button', { name })).toBeNull();
	await click('Up one folder');
	expect(await button('a.csv')).toHaveAttribute('aria-pressed', 'true');
	await click('Query selected files');
	expect(onSelect).toHaveBeenCalledWith(expect.objectContaining({ keys: ['a.csv', 'data/b.csv'] }));
});

it('submits search explicitly, handles sparse pages and passes a single ETag', async () => {
	const { user, click, fetch, onSelect } = setup(({ pathname, searchParams }) => {
		if (!pathname.endsWith('/search')) return page([]);
		expect(searchParams.get('query')).toBe('xyz');
		return searchParams.has('cursor') ? page([object('part/xyz.csv')]) : page([], 'more');
	});
	await click('Browse S3 files');
	await click('lake');
	await screen.findByText('No supported paths on this page.');
	await user.type(screen.getByLabelText('Search file keys'), 'xyz');
	expect(fetch).toHaveBeenCalledTimes(2);
	await click('Search files');
	await click('Continue search');
	await click('part/xyz.csv');
	await click('Query selected file');
	expect(onSelect).toHaveBeenCalledWith(
		expect.objectContaining({ etag: 'abc', key: 'part/xyz.csv' }),
	);
});

it('keeps manual entry available and allows retry on listing denial', async () => {
	let allow = false;
	const { click } = setup(() => (allow ? page([object('a.csv')]) : denied()));
	await click('Browse S3 files');
	await click('lake');
	expect(await screen.findByRole('alert')).toHaveTextContent(/Listing denied.*manually/);
	allow = true;
	await click('Retry listing');
	await button('a.csv');
});

it('only scans a folder on request and reviews a mixed paged dataset before handoff', async () => {
	const { click, fetch, onSelect } = setup(({ searchParams: p }) => {
		if (!p.has('prefix')) return page([folder('data/')]);
		if (!p.has('fresh')) return page([folder('data/day=1/')]);
		if (p.get('prefix') === 'data/day=1/')
			return page([object('data/day=1/'), object('data/day=1/b.csv')]);
		if (p.has('cursor')) return page([object('data/a.csv'), object('data/note.pdf')]);
		return page(
			[object('data/photo.jpg'), folder('data/day=1/'), object('data/file.parquet')],
			'more',
		);
	});
	await click('Browse S3 files');
	await click('lake');
	await click('data');
	await button('day=1');
	expect(fetch).toHaveBeenCalledTimes(3);
	await click('List CSV');
	expect(await screen.findByRole('status')).toHaveTextContent(
		/2 CSV matches.*4 other files excluded/,
	);
	expect(screen.getByText('data/day=1/b.csv')).toBeInTheDocument();
	expect(fetch).toHaveBeenCalledTimes(6);
	expect(onSelect).not.toHaveBeenCalled();
	await click('Query selected files');
	expect(onSelect).toHaveBeenCalledWith(
		expect.objectContaining({ keys: ['data/a.csv', 'data/day=1/b.csv'] }),
	);
});

it('cancels a folder scan without offering partial matches', async () => {
	let signal: AbortSignal | null | undefined;
	const { click, onSelect } = setup(({ searchParams: p }, requestSignal) => {
		if (!p.has('prefix')) return page([folder('data/')]);
		if (!p.has('fresh')) return page([]);
		if (!p.has('cursor')) return page([object('data/a.csv')], 'more');
		signal = requestSignal;
		return new Promise((resolve) => signal?.addEventListener('abort', () => resolve(page([]))));
	});
	await click('Browse S3 files');
	await click('lake');
	await click('data');
	await click('List CSV');
	await waitFor(() => expect(signal).toBeDefined());
	await click('Cancel folder scan');
	expect(signal?.aborted).toBe(true);
	expect(screen.queryByText(/Query selected/)).not.toBeInTheDocument();
	expect(onSelect).not.toHaveBeenCalled();
});

it.each([true, false])(
	'keeps failed and truncated scans out of the editor (access denied %s)',
	async (deny) => {
		const { click, onSelect } = setup(({ searchParams: p }) => {
			if (!p.has('prefix')) return page([folder('data/')]);
			if (!p.has('fresh')) return page([]);
			if (p.has('cursor'))
				return deny
					? denied()
					: page(Array.from({ length: 32 }, (_, i) => object(`data/${i}.csv`)));
			return page([object('data/a.csv')], 'more');
		});
		await click('Browse S3 files');
		await click('lake');
		await click('data');
		await click('List CSV');
		expect(await screen.findByRole('alert')).toHaveTextContent(
			deny ? /Listing denied/ : /Incomplete listing/,
		);
		expect(screen.queryByText(/Query selected/)).not.toBeInTheDocument();
		expect(onSelect).not.toHaveBeenCalled();
	},
);

it('offers no SQL action for a media selection', () => {
	renderWithClient(
		<S3SelectionAction bucket="lake" keys={['photo.jpg', 'film.mp4']} onSelect={vi.fn()} />,
	);
	expect(screen.queryByRole('button')).not.toBeInTheDocument();
	expect(screen.queryByRole('status')).not.toBeInTheDocument();
});
