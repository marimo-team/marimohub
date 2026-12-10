import { createServer } from 'node:http';
import type { Server } from 'node:http';
import { build } from 'vite-plus';
import type { EditorView } from '../src/protocol';
import type { createHostBridge } from '../src/host';
import { NOTEBOOK_IFRAME_SANDBOX } from '../src/host';
import { notebookPath, resolveNotebookPath } from '../src/path';
import { notebookQueryParams } from '../src/query';

const excludedKeys = ['provider'];

declare global {
	interface Window {
		bridge: ReturnType<typeof createHostBridge>;
		editorView?: EditorView;
		connect: () => void;
		navigateNotebook: (query: string) => void;
		navigationBehavior: 'accept' | 'reject' | 'throw';
		navigationRequests: number;
		updates: number;
		loads: number;
	}
}

async function bundle(entry: string): Promise<string> {
	const result = await build({
		configFile: false,
		logLevel: 'silent',
		build: {
			write: false,
			minify: false,
			lib: { entry: new URL(entry, import.meta.url).pathname, formats: ['es'] },
		},
	});
	const built = Array.isArray(result) ? result[0] : result;
	if (!('output' in built)) throw new Error('Unexpected watch build');
	const output = built.output;
	const chunk = output.find((item) => item.type === 'chunk');
	if (!chunk) throw new Error('Missing browser bundle');
	return chunk.code;
}

async function listen(server: Server): Promise<string> {
	await new Promise<void>((resolve) => {
		server.listen(0, '127.0.0.1', resolve);
	});
	const address = server.address();
	if (!address || typeof address === 'string') throw new Error('Missing server address');
	return `http://127.0.0.1:${address.port}`;
}

export async function harness(options: { sandboxBasePath?: string } = {}) {
	const [hostScript, notebookScript, queryScript] = await Promise.all([
		bundle('../src/host.ts'),
		bundle('../src/notebook.ts'),
		bundle('../src/query.ts'),
	]);
	let hostOrigin = '';
	const child = createServer((req, res) => {
		if (req.url === '/redirect') {
			res.writeHead(302, { Location: `${hostOrigin}/prefix/app/match?id=xyz#section` });
			res.end();
			return;
		}
		if (req.url === '/incompatible') {
			res.setHeader('Content-Type', 'text/html');
			res.end(
				`<script>addEventListener('message', () => parent.postMessage({namespace:'marimohub.notebook-bridge',kind:'ready',documentId:'v2-document',version:{major:2,minor:0},capabilities:['query-params.v1']}, '${hostOrigin}'));</script><p>Unsupported notebook</p>`,
			);
			return;
		}
		res.setHeader(
			'Content-Type',
			req.url === '/notebook.js' ? 'application/javascript' : 'text/html',
		);
		res.end(
			req.url === '/notebook.js'
				? notebookScript
				: `<script type="module">
   import { startNotebookBridge } from '/notebook.js';
   window.bridge = startNotebookBridge({parentOrigin: '${hostOrigin}'});
   if (new URLSearchParams(location.search).has('early')) history.replaceState({}, '', '?early=observed&access_token=private');
  </script><p>Notebook</p>`,
		);
	});
	const childOrigin = await listen(child);
	const sandboxUrl = options.sandboxBasePath
		? new URL(options.sandboxBasePath, childOrigin).href
		: undefined;
	const host = createServer((req, res) => {
		const script =
			req.url === '/host.js' ? hostScript : req.url === '/query.js' ? queryScript : undefined;
		res.setHeader('Content-Type', script ? 'application/javascript' : 'text/html');
		if (script) {
			res.end(script);
			return;
		}
		if (req.url?.startsWith('/prefix/app/')) {
			res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
			res.end('<h1>Hub app</h1>');
			return;
		}
		const params = new URL(req.url!, 'http://localhost').searchParams;
		const explicitSource = params.get('child');
		let source = explicitSource ?? `${childOrigin}/?early=1`;
		if (sandboxUrl && explicitSource === null) {
			const base = new URL(sandboxUrl);
			const path = notebookPath(params);
			const target = path ? (resolveNotebookPath(base, path) ?? base) : base;
			target.search = notebookQueryParams(params, excludedKeys).toString();
			source = target.href;
		}
		// Test-only fixture URLs are escaped as data, never HTML attributes.
		res.end(`<iframe id="frame" sandbox="${NOTEBOOK_IFRAME_SANDBOX}" referrerpolicy="no-referrer"></iframe>
  <script type="module">
   import { createHostBridge } from '/host.js';
   import { mergeNotebookQuery } from '/query.js';
   const frame = document.querySelector('iframe');
   const excludedKeys = ${JSON.stringify(excludedKeys)};
   const navigationEnabled = new URLSearchParams(location.search).has('navigation');
   window.updates = 0; window.loads = 0;
   window.navigationBehavior = 'accept'; window.navigationRequests = 0;
   frame.addEventListener('load', () => window.loads++);
   window.connect = () => { window.bridge?.dispose(); window.bridge = createHostBridge({iframe: frame, origin: ${JSON.stringify(new URL(source).origin)}, sandboxUrl: ${JSON.stringify(sandboxUrl)}, excludedKeys,
   ...(new URL(frame.src).searchParams.has('show-chrome') ? {onView: view => window.editorView = view} : {}),
   ...(navigationEnabled ? {
    appBaseUrl: location.origin + '/prefix/app/',
    onNavigateApp({slug, entries, hash}) {
     window.navigationRequests++;
     if (window.navigationBehavior === 'throw') throw new Error('Router unavailable');
     if (window.navigationBehavior === 'reject') return false;
     const query = new URLSearchParams(entries).toString();
     history.pushState({}, '', '/prefix/app/' + slug + (query ? '?' + query : '') + hash);
     return true;
    }
   } : {}), onQuery({entries, path}) {
    window.updates++; const query = mergeNotebookQuery(location.search, entries, excludedKeys, path);
    history.replaceState(history.state, '', location.pathname + query + location.hash);
    return true;
   }}); };
   window.navigateNotebook = (query) => {
    window.bridge.dispose();
    history.pushState(history.state, '', location.pathname + query + location.hash);
    const next = new URL(frame.src); next.search = query;
    frame.src = next.href;
    window.connect();
   };
   frame.src = ${JSON.stringify(source)};
   setTimeout(window.connect, ${params.get('delay') === '1' ? 500 : 0});
  </script>`);
	});
	hostOrigin = await listen(host);
	return {
		hostOrigin,
		childOrigin,
		async close() {
			await Promise.all(
				[host, child].map(
					(server) =>
						new Promise<void>((resolve, reject) => {
							server.close((error) => (error ? reject(error) : resolve()));
						}),
				),
			);
		},
	};
}
