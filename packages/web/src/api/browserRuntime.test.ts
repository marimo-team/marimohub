import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadBrowserSource, saveBrowserSource, saveBrowserWorkspace } from './browserRuntime';

afterEach(() => vi.unstubAllGlobals());

const initial = 'a'.repeat(64);
const next = 'b'.repeat(64);

function response(etag?: string, files: string[] = [], workspaceRevision = initial) {
	return Response.json(
		{
			success: true,
			data: {
				code: 'initial',
				title: 'Demo',
				workspace: { entry: 'notebook.py', directories: [], files, revision: workspaceRevision },
			},
		},
		{ headers: etag ? { etag } : {} },
	);
}

describe('browser source preconditions', () => {
	it.each([undefined, '*', '""', 'W/""', '"first", "second"', 'unquoted'])(
		'rejects %s at load and after a write',
		async (etag) => {
			const fetch = vi.fn(async () => response(etag));
			vi.stubGlobal('fetch', fetch);
			await expect(loadBrowserSource('p', 'n')).rejects.toThrow('precondition');
			await expect(saveBrowserSource('p', 'n', 'edited', '"one"')).rejects.toThrow('precondition');
			expect(fetch).toHaveBeenCalledTimes(2);
		},
	);

	it('never sends a wildcard as a save precondition', async () => {
		const fetch = vi.fn(async () => response('"next"'));
		vi.stubGlobal('fetch', fetch);
		await expect(saveBrowserSource('p', 'n', 'edited', '*')).rejects.toThrow('precondition');
		expect(fetch).not.toHaveBeenCalled();
	});

	it('preserves weak validators across compressed reads and conditional writes', async () => {
		const fetch = vi
			.fn<typeof globalThis.fetch>()
			.mockResolvedValueOnce(response('W/"one"'))
			.mockResolvedValueOnce(response('"two"'));
		vi.stubGlobal('fetch', fetch);
		const source = await loadBrowserSource('p', 'n');
		expect(fetch.mock.calls[0][0]).toContain('/notebooks/n/content?editor=browser');
		expect(await saveBrowserSource('p', 'n', 'edited', source.revision)).toBe('"two"');
		expect(new Headers(fetch.mock.calls[1][1]?.headers).get('if-match')).toBe('W/"one"');
	});
});

describe('browser workspace requests', () => {
	const changes = {
		files: [{ path: 'data/input.bin', bytes: new Uint8Array([0, 255]) }],
		deleted: ['old'],
		directories: ['empty'],
		removedDirectories: [],
	};
	it('sends ordered binary parts and keeps both revisions in the parent', async () => {
		const fetch = vi
			.fn<typeof globalThis.fetch>()
			.mockResolvedValue(
				Response.json({ success: true, data: { revision: next } }, { headers: { ETag: '"two"' } }),
			);
		vi.stubGlobal('fetch', fetch);
		expect(await saveBrowserWorkspace('p', 'n', 'code', 'W/"one"', initial, changes)).toEqual({
			revision: '"two"',
			workspaceRevision: next,
		});
		const [url, init] = fetch.mock.calls[0];
		expect(url).toContain('/notebooks/n/workspace/sync');
		expect(new Headers(init?.headers).get('if-match')).toBe('W/"one"');
		const body = init?.body;
		if (!(body instanceof FormData)) throw new Error('Expected multipart form');
		expect(JSON.parse(String(body.get('manifest')))).toMatchObject({
			files: ['data/input.bin'],
			deleted: ['old'],
			directories: ['empty'],
			code: 'code',
			revision: initial,
		});
		expect(body.getAll('files')).toHaveLength(1);
	});
	it('rechecks the launch snapshot after reading files outside the lease', async () => {
		const fetch = vi
			.fn<typeof globalThis.fetch>()
			.mockResolvedValueOnce(response('"one"', ['helper.py']))
			.mockResolvedValueOnce(new Response('print(42)'))
			.mockResolvedValueOnce(response('"one"', ['helper.py'], next));
		vi.stubGlobal('fetch', fetch);
		await expect(loadBrowserSource('p', 'n')).rejects.toThrow('changed while loading');
	});
	it.each([204, 206])('refuses an incomplete download with status %i', async (status) => {
		const fetch = vi
			.fn<typeof globalThis.fetch>()
			.mockResolvedValueOnce(response('"one"', ['helper.py']))
			.mockResolvedValueOnce(new Response(null, { status }))
			.mockResolvedValueOnce(response('"one"', ['helper.py']));
		vi.stubGlobal('fetch', fetch);
		await expect(loadBrowserSource('p', 'n')).rejects.toThrow('helper.py');
	});
	it('aborts startup when only the source ETag changed during download', async () => {
		const fetch = vi
			.fn<typeof globalThis.fetch>()
			.mockResolvedValueOnce(response('"one"', ['helper.py']))
			.mockResolvedValueOnce(new Response('print(42)'))
			.mockResolvedValueOnce(response('"two"', ['helper.py']));
		vi.stubGlobal('fetch', fetch);
		await expect(loadBrowserSource('p', 'n')).rejects.toThrow('changed while loading');
	});
	it.each([
		['"two"', undefined],
		['"two"', '*'],
		['"two"', 'x'.repeat(64)],
		['*', next],
		['', next],
	])('refuses unsafe acknowledgements (%s, %s) without replay', async (etag, revision) => {
		const fetch = vi
			.fn<typeof globalThis.fetch>()
			.mockResolvedValue(
				Response.json({ success: true, data: { revision } }, { headers: { etag: etag ?? '' } }),
			);
		vi.stubGlobal('fetch', fetch);
		await expect(
			saveBrowserWorkspace('p', 'n', 'code', '"one"', initial, changes),
		).rejects.toThrow();
		expect(fetch).toHaveBeenCalledOnce();
	});
	it('refuses to launch a partial workspace if any file is missing', async () => {
		const launch = Response.json(
			{
				success: true,
				data: {
					code: 'initial',
					workspace: {
						entry: 'app.py',
						directories: [],
						files: ['data/é & a.bin'],
						revision: initial,
					},
				},
			},
			{ headers: { ETag: '"one"' } },
		);
		const fetch = vi
			.fn<typeof globalThis.fetch>()
			.mockResolvedValueOnce(launch)
			.mockResolvedValueOnce(
				Response.json(
					{ success: false, error: { code: 'NOT_FOUND', message: 'missing input' } },
					{ status: 404 },
				),
			);
		vi.stubGlobal('fetch', fetch);
		await expect(loadBrowserSource('p', 'n')).rejects.toThrow('missing input');
		expect(fetch.mock.calls[1][0]).toContain('/workspace/files?path=data%2F%C3%A9+%26+a.bin');
	});
});
