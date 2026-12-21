import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
// @ts-expect-error Node build script is intentionally executable without a TS loader.
import * as build from './build.mjs';

const { prepareAssets, releaseAssets, prepareAppSettings, prepareRuntimeHtml, prepareSaveWorker } =
	build;

describe('browser runtime assets', () => {
	it('rejects a partial export even when its version and module entry look correct', () => {
		const incomplete =
			'<script type="module" crossorigin src="./assets/index-s-M1OXjs.js"></script><script>{"version": "0.25.2"}</script></body>';
		expect(() => prepareRuntimeHtml(incomplete)).toThrow();
	});

	it('checks the released bytes before patching any module even when all filenames match', async () => {
		const dir = await mkdtemp(join(tmpdir(), 'wasm-assets-'));
		const assets = join(dir, 'assets');
		try {
			await mkdir(assets);
			for (const name of releaseAssets) await writeFile(join(assets, name), 'different build');
			await expect(prepareAssets(dir)).rejects.toThrow('Unexpected marimo 0.25.2 assets');
			for (const name of releaseAssets)
				expect(await readFile(join(assets, name), 'utf8')).toBe('different build');
			await expect(readFile(join(dir, 'marimo-state.js'))).rejects.toMatchObject({
				code: 'ENOENT',
			});
		} finally {
			await rm(dir, { recursive: true, force: true });
		}
	});

	it('rejects unexpected upstream bundles instead of silently losing metadata', () => {
		expect(() => prepareAppSettings('different upstream code')).toThrow();
		expect(() => prepareSaveWorker('different upstream code')).toThrow();
		expect(() => build.prepareSessionWorker('different upstream code')).toThrow();
		expect(() => build.prepareSessionBridge('different upstream code')).toThrow();
		expect(() => prepareRuntimeHtml('<html>different version</html>')).toThrow();
	});

	it('embeds a runnable blank app for launches without source', () => {
		const input = `<script type="module" crossorigin src="./assets/index-s-M1OXjs.js"></script>
			<script data-marimo="true">Object.defineProperty(window, "__MARIMO_EXPORT_CONTEXT__", {})</script>
			<marimo-code>prior source</marimo-code>
			<script>{"version": "0.25.2", "auto_instantiate": false, "autosave": "off"}</script></body>`;
		expect(() =>
			prepareRuntimeHtml(input.replace('./assets/index-s-M1OXjs.js', 'https://example.com/app.js')),
		).toThrow();
		const html = prepareRuntimeHtml(input);
		const template = html.match(/<marimo-code hidden>(.*?)<\/marimo-code>/)?.[1];
		expect(decodeURIComponent(template ?? '')).toContain('app = marimo.App()');
		expect(html).not.toContain('prior source');
	});

	it('rejects a settings form with an ambiguous submission hook', () => {
		const settings = 'await u({config:e}).then(()=>{n(e)}).catch(()=>{n(e)})';
		expect(() => prepareAppSettings(settings)).toThrow();
		expect(() => prepareAppSettings(`${settings}b.handleSubmit(w);b.handleSubmit(w)`)).toThrow();
	});

	it('delegates startup and saves without running marimo’s browser cache writes', () => {
		const start = 'maxRequestTime:2e4;startSession({queryParameters:a,code:t||n||``,filename:r,';
		const save = 'sendSave=async e=>{await this.saveRpc.saveNotebook(e);cache(e)};sendCopy=copy;';
		const bridge = build.prepareSessionBridge(start + save);
		expect(bridge).toContain('maxRequestTime:Infinity');
		expect(bridge).toContain('__MARIMO_EXPORT_CONTEXT__.start(this)');
		expect(bridge).toContain('__MARIMO_EXPORT_CONTEXT__.save(e)');
		expect(bridge).not.toContain('cache(e)');
		expect(bridge).toContain('sendCopy=copy;');
		expect(() => build.prepareSessionBridge(start)).toThrow('re-audit');
		expect(() => build.prepareSessionBridge(start + save + save)).toThrow('re-audit');
	});

	it('uses the workspace entry for serialization, settings and layout files', () => {
		const worker = prepareSaveWorker(
			'await n.mountFilesystem?.({code:``,filename:null});nl=u({readFile:async e=>(await tl,se(self.pyodide.FS.readFile(e))),readNotebook:async()=>(await tl,U.readNotebook(self.pyodide)),saveNotebook:',
		);
		expect(worker).toContain('U.NOTEBOOK_FILENAME=e.filename');
		expect(worker).toContain('FS.writeFile(e.filename,e.code)');
		expect(worker).toContain('FS.readFile(U.NOTEBOOK_FILENAME)');
		expect(worker).toContain('app.config.layout_file');
		expect(worker).toContain('save_app_config(json.loads(data))');
	});
});
