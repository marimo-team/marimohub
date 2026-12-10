import { z } from 'zod';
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
	marimo_version: z.string().min(1),
	source_sha256: z.string().regex(/^[a-f0-9]{64}$/),
	html: z.string().min(1),
});
export type EditorPage = z.infer<typeof EditorPageSchema>;

const CaptureReplySchema = EditorPageSchema.extend({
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
    source = path.read_bytes()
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
	if (!PLAIN_ROUTE.test(base_url)) throw new Error('Editor page has no relocatable route');
	// marimo writes its own route into the page (server config, link previews). The route
	// names one session, so the next session's route takes its place. This runs before the
	// cells are added: a route that the author typed into a cell is the author's text.
	let template = html.replaceAll(base_url, ROUTE_PLACEHOLDER);
	template = replaceOnce(template, /^(\s*"notebook": )null,$/, cells);
	template = replaceOnce(template, /^(\s*"session": )null,$/, SESSION_PLACEHOLDER);
	return { ...page, html: template };
}

/**
 * The document for a starting session, served at `route` (marimo's `--base-url`). The page
 * attaches by itself once its health request succeeds; the trailing script reloads it if the
 * new sandbox runs another marimo release, whose server would not match this page's frontend.
 */
export function renderEditorPage(
	page: EditorPage,
	session: unknown,
	route: string,
): string | undefined {
	if (!PLAIN_ROUTE.test(route)) return undefined;
	const html = page.html
		.replaceAll(ROUTE_PLACEHOLDER, route)
		.replace(SESSION_PLACEHOLDER, () => (session === undefined ? 'null' : jsonScript(session)));
	const guard = `<script data-marimohub="editor-page">(async()=>{const v=${jsonScript(page.marimo_version)};for(;;){try{const r=await fetch(new URL("api/version",document.baseURI),{cache:"no-store"});if(r.ok){if((await r.text()).trim()!==v)location.reload();return}if(r.status!==503)return}catch{}await new Promise((d)=>setTimeout(d,2000))}})()</script>`;
	const end = html.lastIndexOf('</body>');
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
			// The notebook has no editor page to capture; this is not a failure.
			count({ outcome: 'skipped', reason: skipped.data.skipped });
			return;
		}
		const page = JSON.stringify(buildEditorPage(reply));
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
