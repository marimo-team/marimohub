import { z } from 'zod';
import type { LocalPublicationVersion } from '../../schema';
import { withDeadline } from '../../async';
import { MARIMO_PORT } from '../../constants';
import { logOperationalError } from '../../operationalLog';
import type { Metrics } from '../../ports/metrics';
import type { SandboxInstance } from '../../ports/sandbox';
import { KERNEL_AUTH_TOKEN_FILE } from './kernelAuth';
import { KERNEL_BOOTSTRAP_LAUNCHER } from './kernelBootstrap/command';
import { resolveBridgeLauncher, sandboxKernelPort } from './notebookBridgePaths';
import type { NotebookBridgeTarget } from './notebookBridgePaths';
import { shellQuote } from './shell';

export const EDITOR_PAGE_CAPTURE_TIMEOUT_MS = 5_000;
export const MAX_EDITOR_PAGE_BYTES = 4 * 1024 * 1024;
/** Larger outputs open with code only; the kernel restores them after it attaches. */
export const MAX_EDITOR_PAGE_SESSION_BYTES = 16 * 1024 * 1024;

const SESSION_PLACEHOLDER = '"__MARIMOHUB_EDITOR_PAGE_SESSION__"';
const ROUTE_PLACEHOLDER = '/__MARIMOHUB_EDITOR_PAGE_ROUTE__';
// A route of these characters needs no escaping in JSON or in an HTML attribute.
const PLAIN_ROUTE = /^(?:\/[A-Za-z0-9._~-]+)+$/;
const RESERVED = [SESSION_PLACEHOLDER, ROUTE_PLACEHOLDER];

export interface EditorPageCaptureConfig {
	metrics?: Metrics;
	captureEditorPages?: boolean;
	editorPageBridgeLauncher?: string;
}

/** The stored sidecar: marimo's own editor page with a slot for the saved session. */
export const EditorPageSchema = z.object({
	root_only: z.literal(true).optional(),
	marimo_version: z.string().min(1),
	source_sha256: z.string().regex(/^[a-f0-9]{64}$/),
	html: z.string().min(1),
});
export type EditorPage = z.infer<typeof EditorPageSchema>;

export function fitsEditorPageLimit(text: string): boolean {
	// Each UTF-16 code unit needs at most three UTF-8 bytes. Avoid a buffer on the launch path.
	return (
		text.length * 3 <= MAX_EDITOR_PAGE_BYTES ||
		(text.length <= MAX_EDITOR_PAGE_BYTES &&
			new TextEncoder().encode(text).length <= MAX_EDITOR_PAGE_BYTES)
	);
}

export function matchingStarterPage(
	publication: LocalPublicationVersion | undefined,
	page?: EditorPage,
): EditorPage | undefined {
	if (
		!publication?.starter_sha256 ||
		publication.page_snapshot ||
		publication.session_snapshot ||
		publication.html_snapshot ||
		publication.starter_sha256 !== page?.source_sha256
	)
		return;
	const parsed = EditorPageSchema.safeParse(page);
	if (parsed.success && fitsEditorPageLimit(parsed.data.html)) return parsed.data;
}

/**
 * The session shape marimo's mount accepts. It rejects any other value and renders an error
 * in place of the notebook, so an incompatible session is left out of the page.
 */
export const EditorPageSessionSchema = z.looseObject({
	version: z.literal('1'),
	cells: z.array(
		z.looseObject({
			id: z.string(),
			code_hash: z.string().nullable(),
			outputs: z.array(z.looseObject({ type: z.string() })),
			console: z.array(z.looseObject({ type: z.string() })),
		}),
	),
});

const CaptureReplySchema = EditorPageSchema.omit({ root_only: true }).extend({
	base_url: z.string(),
	notebook: z.looseObject({ version: z.literal('1'), cells: z.array(z.unknown()) }),
});

const SkippedReplySchema = z.object({
	skipped: z.enum(['not_python', 'source_too_large', 'unparseable_source', 'not_a_notebook']),
});

/**
 * Runs with the marimo server's Python. Stdin carries `{ port, base_url, token_file,
 * authenticated, notebook_path }`; stdout carries the served page and the parsed notebook, or
 * `{ skipped }` for a file that is not a marimo notebook.
 * The page comes from the live server so its configuration, paths, and asset links are
 * exactly what the next editor would receive.
 */
export const EDITOR_PAGE_CLIENT = String.raw`
import hashlib, json, sys
from pathlib import Path
from urllib.request import Request, build_opener, ProxyHandler, HTTPRedirectHandler
from marimo._convert.converters import MarimoConvert
from marimo._version import __version__

LIMIT = ${MAX_EDITOR_PAGE_BYTES}

class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None

class Skip(Exception):
    pass

def run(cfg):
    path = Path(cfg["notebook_path"])
    if path.suffix != ".py":
        raise Skip("not_python")
    # Bounded, so a huge file cannot exhaust the sandbox's memory during this optional step.
    with path.open("rb") as file:
        source = file.read(LIMIT + 1)
    if len(source) > LIMIT:
        raise Skip("source_too_large")
    try:
        converted = MarimoConvert.from_py(source.decode("utf-8"))
    except Exception:
        raise Skip("unparseable_source") from None
    if not converted.ir.valid:
        raise Skip("not_a_notebook")
    headers = {}
    if cfg["authenticated"]:
        headers["Authorization"] = "Bearer " + Path(cfg["token_file"]).read_text().strip()
    opener = build_opener(ProxyHandler({}), NoRedirect())
    url = "http://127.0.0.1:" + str(cfg["port"]) + cfg["base_url"] + "/"
    with opener.open(Request(url, headers=headers), timeout=4) as response:
        html = response.read(LIMIT + 1)
    if len(html) > LIMIT:
        raise RuntimeError("Page exceeds limit")
    return {"html": html.decode(), "notebook": converted.to_notebook_v1(),
            "marimo_version": __version__, "base_url": cfg["base_url"],
            "source_sha256": hashlib.sha256(source).hexdigest()}

if __name__ == "__main__":
    try:
        print(json.dumps(run(json.load(sys.stdin))))
    except Skip as reason:
        print(json.dumps({"skipped": str(reason)}))
`;

export function editorPageCommand(
	notebookPath: string,
	port = MARIMO_PORT,
	bridgeLauncher?: string,
): string {
	const source = `${KERNEL_BOOTSTRAP_LAUNCHER}
bridge_launcher = ${bridgeLauncher ? JSON.stringify(bridgeLauncher) : 'None'}
token_file = ${JSON.stringify(KERNEL_AUTH_TOKEN_FILE)}
try:
    for args, runtime in discover_runtimes(token_file, ${port}, bridge_launcher):
        executable, port, base_url, authenticated = runtime
        config = {"port": port, "base_url": base_url, "token_file": token_file,
                  "authenticated": authenticated, "notebook_path": ${JSON.stringify(notebookPath)}}
        result = subprocess.run([executable, "-c", ${JSON.stringify(EDITOR_PAGE_CLIENT)}],
            input=json.dumps(config), text=True, capture_output=True, timeout=${EDITOR_PAGE_CAPTURE_TIMEOUT_MS / 1000})
        if result.returncode == 0:
            print(result.stdout)
            break
    else:
        print("{}")
except Exception:
    print("{}")
`;
	return `python3 -c ${shellQuote(source)}`;
}

/** Match Django's `json_script`: only characters that can end a script element need escaping. */
function jsonScript(value: unknown): string {
	return JSON.stringify(value).replaceAll(
		/[<>&\u2028\u2029]/g,
		(char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`,
	);
}

function replaceOnce(html: string, pattern: RegExp, replacement: string): string {
	const matches = html.match(new RegExp(pattern.source, 'gm'));
	if (matches?.length !== 1) throw new Error(`Editor page has no unique ${pattern.source} slot`);
	// A function replacement keeps `$` sequences in notebook code literal.
	return html.replace(new RegExp(pattern.source, 'm'), (_match, prefix: string) => {
		return `${prefix}${replacement},`;
	});
}

/**
 * Turn the page marimo served into a reusable template. marimo fills `notebook` only for
 * remote kernels and never embeds the session on its own page, so both slots hold `null`.
 */
export function buildEditorPage(reply: unknown): EditorPage {
	const { html, notebook, base_url, ...page } = CaptureReplySchema.parse(reply);
	// Bundled assets load from the sandbox, which does not exist when this page is reused.
	if (/\s(?:src|href)=["']\.\//.test(html))
		throw new Error('Editor page loads assets from its sandbox');
	const cells = jsonScript(notebook);
	// Rendering fills each slot by text, so no slot may also occur in page or notebook content.
	if ([html, cells].some((text) => RESERVED.some((slot) => text.includes(slot))))
		throw new Error('Editor page contains a reserved slot');
	const root = base_url === '' || base_url === '/';
	if (!root && !PLAIN_ROUTE.test(base_url)) throw new Error('Editor page has no relocatable route');
	// marimo writes its own route into the page (server config, link previews). The route
	// names one session, so the next session's route takes its place. This runs before the
	// cells are added: a route that the author typed into a cell is the author's text.
	let template = root ? html : html.replaceAll(base_url, ROUTE_PLACEHOLDER);
	template = replaceOnce(template, /^(\s*"notebook": )null,$/, cells);
	template = replaceOnce(template, /^(\s*"session": )null,$/, SESSION_PLACEHOLDER);
	return { ...page, ...(root && { root_only: true as const }), html: template };
}

/**
 * marimo's event stream gives up after ten failed connections in a row, about 58 seconds
 * of backoff at the least, and a refusal with a 4xx status stops it at once. A page that
 * waited longer than this may no longer be trying to connect.
 */
const STREAM_RETRY_BUDGET_MS = 50_000;
const GUARD_LIFETIME_MS = 30 * 60_000;

/**
 * A script that waits for the sandbox and reloads the page when the page cannot attach by
 * itself: the sandbox runs another marimo release than the page's frontend, or startup
 * outlasted the stream's retries. The reload then loads the live editor.
 */
function attachGuard(marimoVersion: string, reloadOnAttach: boolean): string {
	return `<script data-marimohub="editor-page">
(async () => {
	const version = ${jsonScript(marimoVersion)};
	const started = Date.now();
	const url = new URL("api/version", document.baseURI);
	let refused = false;
	while (Date.now() - started < ${GUARD_LIFETIME_MS}) {
		try {
			const response = await fetch(url, { cache: "no-store" });
			if (response.ok) {
				const liveVersion = (await response.text()).trim();
				if (${reloadOnAttach} || liveVersion !== version || refused || Date.now() - started > ${STREAM_RETRY_BUDGET_MS}) {
					location.reload();
				}
				return;
			}
			if (response.status !== 503) refused = true;
		} catch {}
		await new Promise((resolve) => setTimeout(resolve, 2000));
	}
})();
</script>`;
}

/**
 * The document for a starting session, served at `route` (marimo's `--base-url`), or
 * undefined when this deployment cannot use the page. The page attaches by itself when the
 * sandbox runs; `attachGuard` covers the cases where it cannot.
 */
export function renderEditorPage(
	page: EditorPage,
	session: unknown,
	route: string,
	assetUrl?: string,
	reloadOnAttach = false,
): string | undefined {
	if (page.root_only ? route !== '/' : !PLAIN_ROUTE.test(route)) return undefined;
	// The page names the asset origin of the deployment that captured it. After that
	// setting changes, its frontend may no longer exist there, and the page would stay blank.
	if (assetUrl && !page.html.includes(assetUrl.replaceAll('{version}', page.marimo_version)))
		return undefined;
	const html = page.html
		.replaceAll(ROUTE_PLACEHOLDER, route)
		.replace(SESSION_PLACEHOLDER, () => (session === undefined ? 'null' : jsonScript(session)));
	const end = html.lastIndexOf('</body>');
	const guard = attachGuard(page.marimo_version, reloadOnAttach);
	return end === -1 ? html + guard : html.slice(0, end) + guard + html.slice(end);
}

export async function captureEditorPage(
	sandbox: SandboxInstance,
	notebookId: string,
	notebookPath: string,
	options: { bridge?: NotebookBridgeTarget; metrics?: Metrics },
): Promise<string | undefined> {
	const count = (labels: Record<string, string>) =>
		options.metrics?.increment('editor_page.capture', 1, labels);
	let stage = 'sandbox';
	try {
		const result = await withDeadline(
			() =>
				sandbox.exec(
					editorPageCommand(
						sandbox.resolveProcessPath?.(notebookPath) ?? notebookPath,
						sandboxKernelPort(sandbox),
						resolveBridgeLauncher(sandbox, options.bridge),
					),
					{ timeout: EDITOR_PAGE_CAPTURE_TIMEOUT_MS, maxOutputBytes: 2 * MAX_EDITOR_PAGE_BYTES },
				),
			{
				timeoutMs: EDITOR_PAGE_CAPTURE_TIMEOUT_MS,
				timeoutError: () => new DOMException('Editor page capture timed out', 'TimeoutError'),
			},
		);
		if (!result.success) throw new Error('Editor page capture command failed');
		stage = 'server';
		const reply: unknown = JSON.parse(result.stdout);
		// The launcher prints `{}` when no marimo server answers its client.
		if (reply === null || typeof reply !== 'object' || Object.keys(reply).length === 0)
			throw new Error('No marimo server answered the editor page capture');
		stage = 'template';
		const skipped = SkippedReplySchema.safeParse(reply);
		if (skipped.success) {
			count({ outcome: 'skipped', reason: skipped.data.skipped });
			return;
		}
		const page = JSON.stringify(buildEditorPage(reply));
		if (!fitsEditorPageLimit(page)) {
			count({ outcome: 'skipped', reason: 'page_too_large' });
			return;
		}
		count({ outcome: 'success' });
		return page;
	} catch (error) {
		const timedOut = error instanceof Error && error.name === 'TimeoutError';
		count({ outcome: timedOut ? 'timeout' : 'failed', stage });
		logOperationalError(
			'editor_page_capture_skipped',
			{ operation: 'sandbox.capture_editor_page', notebook_id: notebookId },
			error,
		);
	}
}
