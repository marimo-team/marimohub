import { runInNewContext } from 'node:vm';
import { describe, expect, it, vi } from 'vitest';
import type { SandboxInstance } from '../../ports/sandbox';
import {
	captureConsole,
	editorPageMountConfig as mountConfig,
	servedEditorPage as served,
} from '../../testing/editorPage';
import {
	buildEditorPage,
	captureEditorPage,
	EDITOR_PAGE_CAPTURE_TIMEOUT_MS,
	editorPageCommand,
	renderEditorPage,
} from './editorPage';

const SOURCE_SHA256 = 'a'.repeat(64);
const ROUTE = '/hub/proxy/token-b';

function reply(overrides: Record<string, unknown> = {}) {
	return {
		html: served(),
		notebook: { version: '1', metadata: {}, cells: [{ id: 'a', code: 'x = 1' }] },
		marimo_version: '0.26.0',
		source_sha256: SOURCE_SHA256,
		base_url: '/proxy/token-a',
		...overrides,
	};
}

describe('buildEditorPage', () => {
	it('fills the notebook and leaves a slot for the session', () => {
		const page = buildEditorPage(reply());
		expect(page).toMatchObject({ marimo_version: '0.26.0', source_sha256: SOURCE_SHA256 });
		expect(page).not.toHaveProperty('base_url');
		const config = mountConfig(renderEditorPage(page, { version: '1', cells: [] }, ROUTE)!);
		expect(config.notebook).toEqual(reply().notebook);
		expect(config.session).toEqual({ version: '1', cells: [] });
		expect(config.pairConfig).toEqual({ hostEnabled: true });
	});

	it('keeps notebook code that could end the script or expand a replacement', () => {
		const code = 'print("</script><script>alert(1)</script>") # $& $1 $`  ';
		const notebook = { version: '1', cells: [{ id: 'a', code }] };
		const page = buildEditorPage(reply({ notebook }));
		expect(page.html).not.toContain('</script><script>alert');
		expect(mountConfig(renderEditorPage(page, undefined, ROUTE)!).notebook).toEqual(notebook);
	});

	it.each([
		['a page that already has a notebook', served({ notebook: '{"version": "1"}' })],
		['a page that already has a session', served({ session: '{"version": "1"}' })],
		['a second notebook slot', served({ head: '<script>\n"notebook": null,\n</script>' })],
		['assets served by the sandbox', served().replace('https://cdn.example/', './')],
		['an unknown page', '<html></html>'],
	])('rejects %s', (_name, html) => {
		expect(() => buildEditorPage(reply({ html }))).toThrow();
	});

	it('moves the routes marimo wrote into the page to the next session', () => {
		const head =
			'<meta property="og:image" content="/proxy/token-a/og/thumbnail" />\n' +
			'<marimo-user-config data-config="{&quot;base_url&quot;: &quot;/proxy/token-a&quot;}" hidden>';
		const page = buildEditorPage(reply({ html: served({ head }) }));
		expect(page.html).not.toContain('token-a');
		const html = renderEditorPage(page, undefined, ROUTE)!;
		expect(html).toContain('content="/hub/proxy/token-b/og/thumbnail"');
		expect(html).toContain('&quot;base_url&quot;: &quot;/hub/proxy/token-b&quot;');
	});

	it.each(['', '/', '/proxy/a b', '/proxy/a"b', '/proxy/a&b'])(
		'rejects a route that would need escaping: %j',
		(route) => {
			expect(() => buildEditorPage(reply({ base_url: route }))).toThrow();
			expect(renderEditorPage(buildEditorPage(reply()), undefined, route)).toBeUndefined();
		},
	);

	it('keeps a route that the author typed into a cell', () => {
		const code = 'mo.md("see https://hub.example/proxy/token-a/ for the live copy")';
		const notebook = { version: '1', cells: [{ id: 'a', code }] };
		const head = '<meta property="og:image" content="/proxy/token-a/og/thumbnail" />';
		const page = buildEditorPage(reply({ notebook, html: served({ head }) }));
		const html = renderEditorPage(page, undefined, ROUTE)!;
		expect(mountConfig(html).notebook).toEqual(notebook);
		expect(html).toContain('content="/hub/proxy/token-b/og/thumbnail"');
	});

	it.each([
		['the session slot as a cell name', { name: '__MARIMOHUB_EDITOR_PAGE_SESSION__' }],
		['the route slot in code', { code: 'x = "/__MARIMOHUB_EDITOR_PAGE_ROUTE__/y"' }],
	])('rejects a notebook that contains %s', (_name, cell) => {
		const notebook = { version: '1', cells: [{ id: 'a', code: '', ...cell }] };
		expect(() => buildEditorPage(reply({ notebook }))).toThrow(/reserved slot/);
	});

	it.each([
		['no cells', []],
		[
			'unicode, quotes, and line breaks',
			[{ id: 'a', code: "π = \"日本語 🎉\"\n\ttext = 'it\\'s'\r\n# \u0000 \u2029" }],
		],
		['a large cell', [{ id: 'a', code: 'x = 1\n'.repeat(50_000) }]],
	])('round-trips a notebook with %s', (_name, cells) => {
		const notebook = { version: '1', cells };
		const page = buildEditorPage(reply({ notebook }));
		expect(mountConfig(renderEditorPage(page, undefined, ROUTE)!).notebook).toEqual(notebook);
	});

	it('rejects a notebook format it does not know', () => {
		expect(() => buildEditorPage(reply({ notebook: { version: '2', cells: [] } }))).toThrow();
		expect(() => buildEditorPage(reply({ notebook: null }))).toThrow();
	});

	it('rejects a reply without the source proof', () => {
		expect(() => buildEditorPage(reply({ source_sha256: 'nope' }))).toThrow();
		expect(() => buildEditorPage({})).toThrow();
	});
});

describe('renderEditorPage', () => {
	const page = buildEditorPage(reply());

	it('renders code only when there is no saved session', () => {
		expect(mountConfig(renderEditorPage(page, undefined, ROUTE)!).session).toBeNull();
	});

	it('escapes session output that could end the script', () => {
		const session = { version: '1', cells: [{ outputs: ['</script><img onerror=x>', '$&'] }] };
		const html = renderEditorPage(page, session, ROUTE)!;
		expect(html).not.toContain('</script><img');
		expect(mountConfig(html).session).toEqual(session);
	});

	it('keeps slot names that appear in saved output', () => {
		const session = {
			version: '1',
			cells: [
				{ outputs: ['"__MARIMOHUB_EDITOR_PAGE_SESSION__"', '/__MARIMOHUB_EDITOR_PAGE_ROUTE__'] },
			],
		};
		expect(mountConfig(renderEditorPage(page, session, ROUTE)!).session).toEqual(session);
	});

	it.each([null, 0, '', []])('embeds a falsy saved session as given: %j', (session) => {
		expect(mountConfig(renderEditorPage(page, session, ROUTE)!).session).toEqual(session);
	});

	it('appends the guard to a page without a body end tag', () => {
		const bare = { ...page, html: page.html.replace('</body>', '') };
		expect(renderEditorPage(bare, undefined, ROUTE)).toMatch(/<\/script>$/);
	});

	describe('version guard', () => {
		// Run the script the page receives, against a stand-in for the browser.
		async function runGuard(responses: (Response | Error)[], version = '0.26.0') {
			const html = renderEditorPage({ ...page, marimo_version: version }, undefined, ROUTE)!;
			const script = html.split('<script data-marimohub="editor-page">')[1].split('</script>')[0];
			const reload = vi.fn();
			const requested: string[] = [];
			const fetch = vi.fn(async (url: URL) => {
				requested.push(String(url));
				const next = responses.shift();
				if (!next) return new Promise<Response>(() => {});
				if (next instanceof Error) throw next;
				return next;
			});
			runInNewContext(script, {
				fetch,
				URL,
				document: { baseURI: 'https://hub.example/hub/proxy/token-b/?theme=dark' },
				location: { reload },
				setTimeout: (resume: () => void) => queueMicrotask(resume),
			});
			await vi.waitFor(() => expect(responses).toHaveLength(0));
			await new Promise((resolve) => setTimeout(resolve, 5));
			return { reload, requested, fetch };
		}

		it('asks the session route for the server version', async () => {
			const { requested } = await runGuard([new Response('0.26.0')]);
			expect(requested).toEqual(['https://hub.example/hub/proxy/token-b/api/version']);
		});

		it('keeps the page when the sandbox runs the same release', async () => {
			const { reload, fetch } = await runGuard([new Response(' 0.26.0\n')]);
			expect(reload).not.toHaveBeenCalled();
			expect(fetch).toHaveBeenCalledOnce();
		});

		it('reloads once when the sandbox runs another release', async () => {
			const { reload, fetch } = await runGuard([new Response('0.27.0')]);
			expect(reload).toHaveBeenCalledOnce();
			expect(fetch).toHaveBeenCalledOnce();
		});

		it('keeps waiting through held requests and network errors', async () => {
			const { reload, fetch } = await runGuard([
				new Response('starting', { status: 503 }),
				new TypeError('network'),
				new Response('starting', { status: 503 }),
				new Response('0.27.0'),
			]);
			expect(fetch).toHaveBeenCalledTimes(4);
			expect(reload).toHaveBeenCalledOnce();
		});

		it.each([401, 403, 404, 410, 500])(
			'stops without reloading when the session answers %i',
			async (status) => {
				const { reload, fetch } = await runGuard([new Response('gone', { status })]);
				expect(reload).not.toHaveBeenCalled();
				expect(fetch).toHaveBeenCalledOnce();
			},
		);

		it('embeds a version that could end the script as data', async () => {
			const version = '</script><script>alert(1)</script>';
			const html = renderEditorPage({ ...page, marimo_version: version }, undefined, ROUTE)!;
			expect(html).not.toContain('<script>alert(1)');
			const { reload } = await runGuard([new Response(version)], version);
			expect(reload).not.toHaveBeenCalled();
		});
	});

	it('reloads a page whose sandbox runs another marimo release', () => {
		const html = renderEditorPage(page, undefined, ROUTE)!;
		const guard = html.slice(html.indexOf('<script data-marimohub="editor-page">'));
		expect(guard).toContain('const v="0.26.0"');
		expect(guard).toContain('location.reload()');
		expect(html.indexOf('data-marimohub')).toBeLessThan(html.lastIndexOf('</body>'));
	});
});

describe('captureEditorPage', () => {
	function sandbox(exec: SandboxInstance['exec']) {
		return { exec } as unknown as SandboxInstance;
	}
	const metrics = () => ({ increment: vi.fn(), gauge: vi.fn(), histogram: vi.fn() });
	it('returns the serialized page and reads the path and port inside the sandbox', async () => {
		const exec = vi.fn().mockResolvedValue({ success: true, stdout: JSON.stringify(reply()) });
		const m = metrics();
		const page = await captureEditorPage(sandbox(exec), 'nb', '/workspace/notebook.py', {
			metrics: m as never,
		});
		expect(JSON.parse(page!)).toMatchObject({ source_sha256: SOURCE_SHA256 });
		expect(exec.mock.calls[0][0]).toContain('/workspace/notebook.py');
		expect(m.increment).toHaveBeenCalledWith('editor_page.capture', 1, { outcome: 'success' });
	});

	it.each([
		['a failed command', { success: false, stdout: '' }, 'sandbox'],
		['no answering server', { success: true, stdout: '{}' }, 'server'],
		['no output', { success: true, stdout: '' }, 'server'],
		['unparseable output', { success: true, stdout: 'Traceback' }, 'server'],
		['a non-object reply', { success: true, stdout: 'null' }, 'server'],
		['a page of an unexpected form', { success: true, stdout: '{"html":"<html>"}' }, 'template'],
	])('skips the page after %s', async (_name, result, stage) => {
		const m = metrics();
		const page = await captureEditorPage(
			sandbox(vi.fn().mockResolvedValue(result)),
			'nb',
			'/workspace/notebook.py',
			{ metrics: m as never },
		);
		expect(page).toBeUndefined();
		expect(m.increment).toHaveBeenCalledWith('editor_page.capture', 1, {
			outcome: 'failed',
			stage,
		});
	});

	it.each(['not_python', 'source_too_large', 'unparseable_source', 'not_a_notebook'])(
		'reports %s as skipped, not as a failure',
		async (reason) => {
			const m = metrics();
			const logs = captureConsole();
			const exec = vi
				.fn()
				.mockResolvedValue({ success: true, stdout: JSON.stringify({ skipped: reason }) });
			const page = await captureEditorPage(sandbox(exec), 'nb', '/workspace/notebook.py', {
				metrics: m as never,
			});
			logs.restore();
			expect(page).toBeUndefined();
			expect(m.increment).toHaveBeenCalledExactlyOnceWith('editor_page.capture', 1, {
				outcome: 'skipped',
				reason,
			});
			expect(logs.lines).toEqual([]);
		},
	);

	it('treats an unknown skip reason as a failure', async () => {
		const m = metrics();
		const exec = vi.fn().mockResolvedValue({ success: true, stdout: '{"skipped":"surprise"}' });
		await captureEditorPage(sandbox(exec), 'nb', '/workspace/notebook.py', { metrics: m as never });
		expect(m.increment).toHaveBeenCalledWith('editor_page.capture', 1, {
			outcome: 'failed',
			stage: 'template',
		});
	});

	it('gives up on a sandbox that never answers', async () => {
		vi.useFakeTimers();
		try {
			const m = metrics();
			const capture = captureEditorPage(
				sandbox(vi.fn(() => new Promise<never>(() => {}))),
				'nb',
				'/workspace/notebook.py',
				{ metrics: m as never },
			);
			await vi.advanceTimersByTimeAsync(EDITOR_PAGE_CAPTURE_TIMEOUT_MS);
			await expect(capture).resolves.toBeUndefined();
			expect(m.increment).toHaveBeenCalledWith('editor_page.capture', 1, {
				outcome: 'timeout',
				stage: 'sandbox',
			});
		} finally {
			vi.useRealTimers();
		}
	});

	it('ignores an answer that arrives after it gave up', async () => {
		vi.useFakeTimers();
		try {
			const late = Promise.withResolvers<{ success: boolean; stdout: string }>();
			const capture = captureEditorPage(
				sandbox(vi.fn(() => late.promise) as never),
				'nb',
				'/workspace/notebook.py',
				{},
			);
			await vi.advanceTimersByTimeAsync(EDITOR_PAGE_CAPTURE_TIMEOUT_MS);
			late.resolve({ success: true, stdout: JSON.stringify(reply()) });
			await expect(capture).resolves.toBeUndefined();
		} finally {
			vi.useRealTimers();
		}
	});

	it('survives a sandbox that fails while resolving paths', async () => {
		const broken = {
			exec: vi.fn(),
			resolveProcessPath: () => {
				throw new Error('sandbox gone');
			},
		} as unknown as SandboxInstance;
		await expect(
			captureEditorPage(broken, 'nb', '/workspace/notebook.py', {}),
		).resolves.toBeUndefined();
		expect(broken.exec).not.toHaveBeenCalled();
	});

	it('logs a failure once, without the page or the error text', async () => {
		const logs = captureConsole();
		const html = served().replace('"notebook": null,', '"notebook": {"secret": "s3cr3t-cell"},');
		const exec = vi
			.fn()
			.mockResolvedValue({ success: true, stdout: JSON.stringify(reply({ html })) });
		await captureEditorPage(sandbox(exec), 'nb-1', '/workspace/notebook.py', {});
		logs.restore();
		expect(logs.lines).toHaveLength(1);
		expect(JSON.parse(logs.lines[0])).toMatchObject({
			event: 'editor_page_capture_skipped',
			notebook_id: 'nb-1',
			error: { name: 'Error' },
		});
		expect(logs.lines[0]).not.toContain('s3cr3t-cell');
		expect(logs.lines[0]).not.toContain('slot');
	});

	it('skips the page when the sandbox rejects', async () => {
		const exec = vi.fn().mockRejectedValue(new Error('gone'));
		await expect(
			captureEditorPage(sandbox(exec), 'nb', '/workspace/notebook.py', {}),
		).resolves.toBeUndefined();
	});
});

describe('editorPageCommand', () => {
	it('quotes the notebook path for both the shell and Python', () => {
		const command = editorPageCommand(`/workspace/it's "odd".py`, 2718);
		expect(command.startsWith('python3 -c ')).toBe(true);
		expect(command).toContain(String.raw`it'\''s \"odd\".py`);
	});
});
