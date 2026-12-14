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
	MAX_EDITOR_PAGE_BYTES,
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

	it.each(['', '/'])('preserves host-root URLs and code for base %j', (base_url) => {
		const notebook = { version: '1', cells: [{ id: 'a', code: 'x = "a/b"' }] };
		const page = buildEditorPage(
			reply({ base_url, notebook, html: served({ head: '<base href="/" />' }) }),
		);
		const html = renderEditorPage(page, undefined, '/')!;
		expect(html).toContain('<base href="/" />');
		expect(html).toContain('https://cdn.example/assets/index.js');
		expect(mountConfig(html).notebook).toEqual(notebook);
		expect(renderEditorPage(page, undefined, ROUTE)).toBeUndefined();
		expect(renderEditorPage(buildEditorPage(reply()), undefined, '/')).toBeUndefined();
	});

	it.each(['/proxy/a b', '/proxy/a"b', '/proxy/a&b'])(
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

	it.each([
		['the same origin', 'https://cdn.example', true],
		['a path on it that the page uses', 'https://cdn.example/assets', true],
		['another origin', 'https://other.example/marimo@{version}/dist', false],
		['the hub in place of a CDN', 'https://hub.example.com/_marimo/{version}', false],
	])(
		'serves the page only from the asset origin it was captured with: %s',
		(_name, assetUrl, served) => {
			expect(renderEditorPage(page, undefined, ROUTE, assetUrl) !== undefined).toBe(served);
		},
	);

	it('matches a versioned asset origin against the release that rendered the page', () => {
		const html = served().replace(
			'https://cdn.example/',
			'https://cdn.example/marimo@0.26.0/dist/',
		);
		const captured = buildEditorPage(reply({ html }));
		const template = 'https://cdn.example/marimo@{version}/dist';
		expect(renderEditorPage(captured, undefined, ROUTE, template)).toBeDefined();
		// A page from another release names another directory.
		expect(
			renderEditorPage({ ...captured, marimo_version: '0.27.0' }, undefined, ROUTE, template),
		).toBeUndefined();
	});

	it('appends the guard to a page without a body end tag', () => {
		const bare = { ...page, html: page.html.replace('</body>', '') };
		expect(renderEditorPage(bare, undefined, ROUTE)).toMatch(/<\/script>$/);
	});

	describe('attach guard', () => {
		// Run the script the page receives, against a stand-in for the browser. Each answer
		// can advance the clock, as a held request does.
		async function runGuard(
			answers: { response: Response | Error; afterMs?: number }[],
			version = '0.26.0',
			reloadOnAttach = false,
		) {
			const html = renderEditorPage(
				{ ...page, marimo_version: version },
				undefined,
				ROUTE,
				undefined,
				reloadOnAttach,
			)!;
			const script = html.split('<script data-marimohub="editor-page">')[1].split('</script>')[0];
			const reload = vi.fn();
			const requested: string[] = [];
			let clock = 1_000_000;
			let pending = answers.length;
			const fetch = vi.fn(async (url: URL) => {
				requested.push(String(url));
				const next = answers.shift();
				if (!next) return new Promise<Response>(() => {});
				clock += next.afterMs ?? 0;
				pending--;
				if (next.response instanceof Error) throw next.response;
				return next.response;
			});
			runInNewContext(script, {
				fetch,
				URL,
				Date: { now: () => clock },
				document: { baseURI: 'https://hub.example/hub/proxy/token-b/?theme=dark' },
				location: { reload },
				setTimeout: (resume: () => void, ms: number) => {
					clock += ms;
					queueMicrotask(resume);
				},
			});
			await vi.waitFor(() => expect(pending).toBe(0));
			await new Promise((resolve) => setTimeout(resolve, 5));
			return { reload, requested, fetch };
		}
		const starting = (afterMs = 20_000) => ({
			response: new Response('starting', { status: 503 }),
			afterMs,
		});
		const ready = (version = '0.26.0') => ({ response: new Response(` ${version}\n`) });

		it('asks the session route for the server version', async () => {
			const { requested } = await runGuard([ready()]);
			expect(requested).toEqual(['https://hub.example/hub/proxy/token-b/api/version']);
		});

		it('keeps the page when the sandbox runs the same release', async () => {
			const { reload, fetch } = await runGuard([starting(), ready()]);
			expect(reload).not.toHaveBeenCalled();
			expect(fetch).toHaveBeenCalledTimes(2);
		});

		it('reloads once when the sandbox runs another release', async () => {
			const { reload, fetch } = await runGuard([ready('0.27.0')]);
			expect(reload).toHaveBeenCalledOnce();
			expect(fetch).toHaveBeenCalledOnce();
		});

		it('reloads the live mount configuration for session-specific filesystem paths', async () => {
			const { reload } = await runGuard([ready()], '0.26.0', true);
			expect(reload).toHaveBeenCalledOnce();
		});

		it('keeps waiting through held requests and network errors', async () => {
			const { reload, fetch } = await runGuard([
				starting(5_000),
				{ response: new TypeError('network') },
				starting(5_000),
				ready(),
			]);
			expect(fetch).toHaveBeenCalledTimes(4);
			expect(reload).not.toHaveBeenCalled();
		});

		it("reloads when startup outlasted the retries of the page's event stream", async () => {
			// Three held requests are more than the stream's 50-second budget.
			const { reload } = await runGuard([starting(), starting(), starting(), ready()]);
			expect(reload).toHaveBeenCalledOnce();
		});

		it.each([401, 403, 404, 410, 500])(
			'reloads once the sandbox runs after a %i, which stops the event stream at once',
			async (status) => {
				const refused = { response: new Response('refused', { status }) };
				const { reload, fetch } = await runGuard([refused, starting(1_000), ready()]);
				expect(fetch).toHaveBeenCalledTimes(3);
				expect(reload).toHaveBeenCalledOnce();
			},
		);

		it('gives up on a session that never answers', async () => {
			// Thirty minutes of answers that each take a minute; a guard that went on would
			// send one more request.
			const dead = Array.from({ length: 30 }, () => ({
				response: new Response('gone', { status: 410 }),
				afterMs: 60_000,
			}));
			const { reload, fetch } = await runGuard(dead);
			expect(reload).not.toHaveBeenCalled();
			expect(fetch).toHaveBeenCalledTimes(30);
		});

		it('embeds a version that could end the script as data', async () => {
			const version = '</script><script>alert(1)</script>';
			const html = renderEditorPage({ ...page, marimo_version: version }, undefined, ROUTE)!;
			expect(html).not.toContain('<script>alert(1)');
			const { reload } = await runGuard([{ response: new Response(version) }], version);
			expect(reload).not.toHaveBeenCalled();
		});
	});

	it('reloads a page whose sandbox runs another marimo release', () => {
		const html = renderEditorPage(page, undefined, ROUTE)!;
		const guard = html.slice(html.indexOf('<script data-marimohub="editor-page">'));
		expect(guard).toContain('const version = "0.26.0"');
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
			metrics: m,
		});
		expect(JSON.parse(page!)).toMatchObject({ source_sha256: SOURCE_SHA256 });
		expect(exec.mock.calls[0][0]).toContain('/workspace/notebook.py');
		expect(m.increment).toHaveBeenCalledWith('editor_page.capture', 1, { outcome: 'success' });
	});

	it('skips a template that exceeds the publication limit after serialization', async () => {
		const notebook = { version: '1', cells: [{ code: '<'.repeat(MAX_EDITOR_PAGE_BYTES / 4) }] };
		const exec = vi
			.fn()
			.mockResolvedValue({ success: true, stdout: JSON.stringify(reply({ notebook })) });
		const m = metrics();
		expect(
			await captureEditorPage(sandbox(exec), 'nb', 'notebook.py', { metrics: m }),
		).toBeUndefined();
		expect(m.increment).toHaveBeenCalledExactlyOnceWith('editor_page.capture', 1, {
			outcome: 'skipped',
			reason: 'page_too_large',
		});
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
			{ metrics: m },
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
				metrics: m,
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
		await captureEditorPage(sandbox(exec), 'nb', '/workspace/notebook.py', { metrics: m });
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
				{ metrics: m },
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
