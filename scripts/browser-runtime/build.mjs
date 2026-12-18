import { mkdtemp, readFile, writeFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { build as bundle } from 'vite-plus';

const blankNotebook =
	'import marimo\napp = marimo.App()\n\n@app.cell\ndef _():\n    return\n\nif __name__ == "__main__":\n    app.run()\n';

function replaceOnce(source, pattern, replacement) {
	const count =
		typeof pattern === 'string'
			? source.split(pattern).length - 1
			: (source.match(new RegExp(pattern.source, 'g')) ?? []).length;
	if (count !== 1) throw new Error('Unexpected marimo bundle structure; re-audit the adapter');
	return source.replace(pattern, replacement);
}

export function prepareRuntimeHtml(html) {
	const entry = html.match(/<script type="module" crossorigin src="([^"]+)"><\/script>/)?.[1];
	if (!entry || !html.includes('"version": "0.25.2"'))
		throw new Error('Expected marimo 0.25.2 export');
	let result = html;
	const replace = (pattern, replacement) => {
		result = replaceOnce(result, pattern, replacement);
	};
	replace(/<script type="module" crossorigin src="[^"]+"><\/script>/, '');
	replace(
		/<script data-marimo="true">\s*Object.defineProperty\(window, "__MARIMO_EXPORT_CONTEXT__"[\s\S]*?<\/script>/,
		'',
	);
	replace(
		/<marimo-code[^>]*>[\s\S]*?<\/marimo-code>/,
		`<marimo-code hidden>${encodeURIComponent(blankNotebook)}</marimo-code>`,
	);
	replace('"auto_instantiate": false', '"auto_instantiate": true');
	replace('"autosave": "off"', '"autosave": "after_delay"');
	replace(
		'</body>',
		`<script type="module" data-marimo-entry="${entry}">import {installBrowserRuntime} from './browser-runtime.js';installBrowserRuntime();</script></body>`,
	);
	return result;
}

// The names are private exports of the pinned marimo build. Fail on a new bundle
// instead of silently subscribing to the wrong atom.
export function editorBindings(assets) {
	const bindings = {
		'useEvent-Dfcbgjhg.js': 'r as store, o as equal',
		'cells-BRkCaSsh.js': 'b as notebook, ca as orderedCells',
		'cell-editor-ADVfycpN.js': 'd as lastSaved',
		'readonly-python-code-DCSMIsTX.js': 'o as layout',
		'config-VPSq73n8.js': 'a as appConfig',
	};
	return Object.entries(bindings)
		.map(([file, names]) => {
			if (!assets.includes(file))
				throw new Error(`Missing ${file}; re-audit the marimo editor bindings`);
			return `export { ${names} } from './assets/${file}';`;
		})
		.join('\n');
}

export function prepareAppSettings(source) {
	// Publish validated settings immediately. Only the session worker notification
	// should be debounced, or a save right after closing Settings sees stale values.
	const notify = replaceOnce(
		source,
		'await u({config:e}).then(()=>{n(e)}).catch(()=>{n(e)})',
		'await u({config:e}).catch(()=>{})',
	);
	return replaceOnce(notify, 'b.handleSubmit(w)', 'b.handleSubmit(e=>{n(e);w(e)})');
}

export function prepareSessionBridge(source) {
	const bridge = replaceOnce(
		source,
		'startSession({queryParameters:a,code:t||n||``,filename:r,',
		'startSession({queryParameters:a,code:t||n||``,workspace:window.__MARIMO_EXPORT_CONTEXT__.workspace,filename:window.__MARIMO_EXPORT_CONTEXT__.workspace.entry,',
	);
	// The Hub queues the session save before taking the filesystem snapshot.
	return replaceOnce(
		bridge,
		'this.pendingSessionSave=this.pendingSessionSave.catch(()=>void 0).then(async()=>{await t,await this.rpc.proxy.request.saveNotebook(e)})',
		'this.pendingSessionSave=t',
	);
}

export function prepareSessionWorker(source) {
	// A fixed loopback host shares IDBFS across notebooks. The Hub supplies the entire initial tree.
	let worker = replaceOnce(
		source,
		'await self.controller.mountFilesystem?.({code:e.code,filename:e.filename});',
		'self.pyodide.FS.mkdirTree("/marimo");self.pyodide.FS.chdir("/marimo");hubWorkspace=hydrateWorkspace(self.pyodide.FS,e.workspace,e.code);',
	);
	worker = replaceOnce(
		worker,
		'const ll=u({startSession:',
		`let hubWorkspace;
	const ll=u({
		workspaceChanged:()=>hubWorkspace.changed(),
		acknowledgeWorkspace:()=>hubWorkspace.acknowledge(),
		downloadWorkspace:layout=>hubWorkspace.download(layout),
		startSession:`,
	);
	worker = replaceOnce(
		worker,
		'saveNotebook:async e=>{await $,await(await sl.promise).save(JSON.stringify(e))}',
		'captureWorkspace:async e=>{await $;const session=await sl.promise;return hubWorkspace.capture(()=>session.save(JSON.stringify(e)))}',
	);
	// Workspace entry names are user-controlled, including quotes.
	worker = replaceOnce(worker, 'filename="${c}",', 'filename=${JSON.stringify(c)},');
	worker = replaceOnce(worker, 'with open("${c}", "r")', 'with open(${JSON.stringify(c)}, "r")');
	return `import { hydrateWorkspace } from "../browser-files.js";\n${worker}`;
}

export function prepareSaveWorker(source) {
	const worker = replaceOnce(
		source,
		'await n.mountFilesystem?.({code:``,filename:null})',
		'self.pyodide.FS.mkdirTree("/marimo"),self.pyodide.FS.chdir("/marimo")',
	);
	const needle =
		'nl=u({readFile:async e=>(await tl,se(self.pyodide.FS.readFile(e))),readNotebook:async()=>(await tl,U.readNotebook(self.pyodide)),saveNotebook:';
	// Seed marimo's serializer so it preserves the original PEP 723 header and app options.
	const methods = `
		loadNotebook:async e=>{
			await tl;
			U.NOTEBOOK_FILENAME=e.filename;
			self.pyodide.FS.mkdirTree(e.filename.slice(0,e.filename.lastIndexOf("/")));
			self.pyodide.FS.writeFile(e.filename,e.code);
		},
		readLayout:async ()=>{
			await tl;
			const path=self.pyodide.runPython(\`
				from marimo._pyodide.bootstrap import AppFileManager
				lambda filename: AppFileManager(filename).app.config.layout_file
			\`)(U.NOTEBOOK_FILENAME);
			const file=U.NOTEBOOK_FILENAME.slice(0,U.NOTEBOOK_FILENAME.lastIndexOf("/")+1)+path;
			return {path:file.slice(U.HOME_DIR.length+1),bytes:self.pyodide.FS.readFile(file)};
		},
		saveAppConfig:async config=>{
			await tl;
			self.pyodide.runPython(\`
				import json
				from marimo._pyodide.bootstrap import AppFileManager
				lambda filename, data: AppFileManager(filename).save_app_config(json.loads(data))
			\`)(U.NOTEBOOK_FILENAME, JSON.stringify(config));
		},`;
	return replaceOnce(
		worker,
		needle,
		needle
			.replace('readFile:', `${methods}readFile:`)
			.replace('U.readNotebook(self.pyodide)', 'se(self.pyodide.FS.readFile(U.NOTEBOOK_FILENAME))'),
	);
}
async function build() {
	const root = fileURLToPath(new URL('../../', import.meta.url));
	const output = resolve(root, process.argv[2] ?? 'dist/browser-runtime');
	const temporary = await mkdtemp(join(tmpdir(), 'hub-wasm-'));
	try {
		const notebook = join(temporary, 'notebook.py');
		await writeFile(notebook, blankNotebook);
		const result = spawnSync(
			'uvx',
			[
				'--from',
				'marimo==0.25.2',
				'marimo',
				'export',
				'html-wasm',
				notebook,
				'-o',
				output,
				'--mode',
				'edit',
			],
			{ stdio: 'inherit' },
		);
		if (result.error) throw result.error;
		if (result.status !== 0) throw new Error('marimo WASM export failed');
		const htmlPath = join(output, 'index.html');
		await writeFile(htmlPath, prepareRuntimeHtml(await readFile(htmlPath, 'utf8')));
		const assets = await readdir(join(output, 'assets'));
		await writeFile(join(output, 'marimo-state.js'), editorBindings(assets));
		const settings = join(output, 'assets', 'app-config-button-BKEG4x9u.js');
		await writeFile(settings, prepareAppSettings(await readFile(settings, 'utf8')));
		for (const [file, prepare] of [
			['state-_Qai_QyX.js', prepareSessionBridge],
			['worker-DTQ7oH2A.js', prepareSessionWorker],
		]) {
			const asset = join(output, 'assets', file);
			await writeFile(asset, prepare(await readFile(asset, 'utf8')));
		}
		const workers = assets.filter((file) => /^save-worker-.*\.js$/.test(file));
		if (workers.length !== 1)
			throw new Error('Expected one save worker; use a fresh output directory');
		const path = join(output, 'assets', workers[0]);
		await writeFile(path, prepareSaveWorker(await readFile(path, 'utf8')));
		await bundle({
			configFile: false,
			build: {
				target: 'es2022',
				rolldownOptions: { external: ['./marimo-state.js'] },
				outDir: output,
				emptyOutDir: false,
				lib: {
					entry: {
						'browser-runtime': join(root, 'packages/notebook-bridge/src/browser-runtime.ts'),
						'browser-files': join(root, 'packages/notebook-bridge/src/browser-files.ts'),
					},
					formats: ['es'],
					fileName: (_, name) => `${name}.js`,
				},
			},
		});
		console.log(`Browser runtime built at ${output}`);
	} finally {
		await rm(temporary, { recursive: true, force: true });
	}
}
if (process.argv[1] && resolve(process.argv[1]) === import.meta.filename) await build();
