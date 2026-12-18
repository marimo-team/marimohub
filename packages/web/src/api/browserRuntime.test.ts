import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadBrowserSource, saveBrowserSource } from './browserRuntime';

afterEach(() => vi.unstubAllGlobals());

function response(etag?: string) {
	return Response.json(
		{ success: true, data: { code: 'initial', title: 'Demo' } },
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
