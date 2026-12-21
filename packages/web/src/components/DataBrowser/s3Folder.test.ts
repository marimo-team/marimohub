import { afterEach, expect, it, vi } from 'vitest';
import { listS3Folder } from './s3Folder';

afterEach(() => vi.unstubAllGlobals());

const folder = { projectId: 'project', integrationId: 'store', bucket: 'lake', prefix: 'data/' };
const scan = (prefix = 'data/') =>
	listS3Folder({ ...folder, prefix }, 'csv', new AbortController().signal);
const object = (key: string) => ({ kind: 'object', key });
const page = (items: unknown[], next_cursor: string | null = null) =>
	Response.json({
		success: true,
		data: { items, next_cursor },
	});

it.each(['', '/', 'data'])('requires a folder boundary for %j', async (prefix) => {
	const fetch = vi.fn();
	vi.stubGlobal('fetch', fetch);
	await expect(scan(prefix)).rejects.toThrow('Choose a folder');
	expect(fetch).not.toHaveBeenCalled();
});

it.each([
	[object('database/b.csv')],
	[{ kind: 'prefix', key: 'database/' }],
	[{ kind: 'prefix', key: 'data/' }],
	[object('data/a.csv'), object('data/a.csv')],
])('fails closed on invalid or repeated entries', async (...items) => {
	vi.stubGlobal('fetch', async () => page(items));
	await expect(scan()).rejects.toThrow(/unexpected path|Duplicate paths/);
});

it('returns no matches for an empty folder', async () => {
	vi.stubGlobal('fetch', async () => page([]));
	await expect(scan()).resolves.toEqual({ format: 'csv', files: [], excluded: 0 });
});

it('bounds listing calls even with empty pages', async () => {
	const fetch = vi.fn(async () => page([], 'more'));
	vi.stubGlobal('fetch', fetch);
	await expect(scan()).resolves.toMatchObject({ truncated: expect.stringContaining('16 pages') });
	expect(fetch).toHaveBeenCalledTimes(16);
});

it('counts non-matching entries against the total scan budget', async () => {
	let count = 0;
	const fetch = vi.fn(async (input: RequestInfo | URL) => {
		const url = new URL(String(input), window.location.origin);
		const limit = Number(url.searchParams.get('limit'));
		return page(
			Array.from({ length: limit }, () => object(`data/${count++}.png`)),
			'more',
		);
	});
	vi.stubGlobal('fetch', fetch);
	await expect(scan()).resolves.toMatchObject({
		excluded: 512,
		truncated: expect.stringContaining('512 entries'),
	});
	expect(fetch).toHaveBeenCalledTimes(6);
});
