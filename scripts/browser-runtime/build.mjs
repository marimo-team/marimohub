import { createHash } from 'node:crypto';
import { cp, mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { build as bundle } from 'vite-plus';

const version = '0.25.2';
const entry = 'index-s-M1OXjs.js';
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
	if (
		!html.includes(`"version": "${version}"`) ||
		!html.includes(`<script type="module" crossorigin src="./assets/${entry}"></script>`)
	)
		throw new Error(`Expected marimo ${version} export`);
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
		`<script type="module" data-marimo-entry="./assets/${entry}">import {installBrowserRuntime} from './browser-runtime.js';installBrowserRuntime();</script></body>`,
	);
	return result;
}

const bindings = {
	'useEvent-Dfcbgjhg.js': 'r as store, o as equal',
	'cells-BRkCaSsh.js': 'b as notebook, ca as orderedCells, d as getCellConfigs',
	'layout-DmcNEu3P.js': 'r as getSerializedLayout',
	'cell-editor-ADVfycpN.js': 'd as lastSaved',
	'readonly-python-code-DCSMIsTX.js': 'o as layout',
	'config-VPSq73n8.js': 'a as appConfig',
};
const patches = {
	'app-config-button-BKEG4x9u.js': prepareAppSettings,
	'state-_Qai_QyX.js': prepareSessionBridge,
	'worker-DTQ7oH2A.js': prepareSessionWorker,
	'save-worker-BbUSwZRG.js': prepareSaveWorker,
};
// Pin the unmodified modules we import or patch, including private export aliases.
const releaseDigest = '99c3ab14cfe56da745ce80628d369d7fbe4850c185fb2c7a8c7ffdc74b7c2f1c';
export const releaseAssets = [entry, ...Object.keys(bindings), ...Object.keys(patches)].sort();

export async function prepareAssets(directory) {
	const digest = createHash('sha256');
	const originals = new Map();
	for (const name of releaseAssets) {
		const source = await readFile(join(directory, 'assets', name));
		digest.update(`${name}\0`).update(createHash('sha256').update(source).digest());
		if (Object.hasOwn(patches, name)) originals.set(name, source.toString('utf8'));
	}
	if (digest.digest('hex') !== releaseDigest) {
		throw new Error(
			`Unexpected marimo ${version} assets. Re-audit the browser adapter before updating the pin.`,
		);
	}
	for (const [name, patch] of Object.entries(patches)) {
		await writeFile(join(directory, 'assets', name), patch(originals.get(name)));
	}
	const state = Object.entries(bindings)
		.map(([file, names]) => `export { ${names} } from './assets/${file}';`)
		.join('\n');
	await writeFile(join(directory, 'marimo-state.js'), state);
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
	// Python can hold the worker indefinitely. The Hub times out commands and HTTP writes separately.
	const bridge = replaceOnce(
		replaceOnce(source, 'maxRequestTime:2e4', 'maxRequestTime:Infinity'),
		'startSession({queryParameters:a,code:t||n||``,filename:r,',
		'startSession({queryParameters:a,...window.__MARIMO_EXPORT_CONTEXT__.start(this),',
	);
	// One save owns both workers. The stock path also copies the source to shared browser storage.
	return replaceOnce(
		bridge,
		/sendSave=async e=>\{.*?\};(?=sendCopy=)/,
		'sendSave=async e=>{this.pendingSessionSave=window.__MARIMO_EXPORT_CONTEXT__.save(e);await this.pendingSessionSave;return null};',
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
		'saveNotebook:async e=>{await $,await(await sl.promise).save(JSON.stringify(e))}',
		`acknowledgeWorkspace:()=>hubWorkspace.acknowledge(),
		downloadWorkspace:layout=>hubWorkspace.download(layout),
		captureWorkspace:async request=>{
			const session=await sl.promise;
			return hubWorkspace.capture(()=>session.save(JSON.stringify(request)));
		}`,
	);
	// Workspace entry names are user-controlled, including quotes.
	worker = replaceOnce(worker, 'filename="${c}",', 'filename=${JSON.stringify(c)},');
	worker = replaceOnce(worker, 'with open("${c}", "r")', 'with open(${JSON.stringify(c)}, "r")');
	worker = replaceOnce(
		worker,
		'Q.send(`ready`,{})',
		'Q.addMessageListener("watchWorkspace",()=>watchWorkspace(hubWorkspace,event=>Q.send.workspaceChanged(event))),Q.send(`ready`,{})',
	);
	return `import { hydrateWorkspace, watchWorkspace } from "../browser-files.js";\nlet hubWorkspace;\n${worker}`;
}

export function prepareSaveWorker(source) {
	const worker = replaceOnce(
		source,
		'await n.mountFilesystem?.({code:``,filename:null})',
		'self.pyodide.FS.mkdirTree("/marimo"),self.pyodide.FS.chdir("/marimo")',
	);
	// Seed marimo's serializer so it preserves the original PEP 723 header and app options.
	return replaceOnce(
		worker,
		'readNotebook:async()=>(await tl,U.readNotebook(self.pyodide)),',
		`readNotebook:async()=>(await tl,se(self.pyodide.FS.readFile(U.NOTEBOOK_FILENAME))),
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
		},`,
	);
}

async function build() {
	const root = fileURLToPath(new URL('../../', import.meta.url));
	const destination = resolve(root, process.argv[2] ?? 'dist/browser-runtime');
	const temporary = await mkdtemp(join(tmpdir(), 'hub-wasm-'));
	try {
		const output = join(temporary, 'runtime');
		const notebook = join(temporary, 'notebook.py');
		await writeFile(notebook, blankNotebook);
		const result = spawnSync(
			'uvx',
			[
				'--no-build-package',
				'marimo',
				'--from',
				`marimo==${version}`,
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
		await prepareAssets(output);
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
		// Copy the entry point last so a failed export or bundle never replaces a working page.
		await cp(output, destination, { recursive: true, filter: (path) => path !== htmlPath });
		await cp(htmlPath, join(destination, 'index.html'));
		console.log(`Browser runtime built at ${destination}`);
	} finally {
		await rm(temporary, { recursive: true, force: true });
	}
}
if (process.argv[1] && resolve(process.argv[1]) === import.meta.filename) await build();
