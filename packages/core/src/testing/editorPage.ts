import { vi } from 'vitest';
import { z } from 'zod';
import { sha256Hex } from '../internal/sha256';
import { buildEditorPage } from '../services/runtime/editorPage';

/** The shape marimo 0.26 serves: one JSON value per line inside a frozen mount config. */
export function servedEditorPage(
	overrides: { head?: string; notebook?: string; session?: string } = {},
): string {
	return `<!DOCTYPE html>
<html>
  <head>
    <script type="module" crossorigin src="https://cdn.example/assets/index.js"></script>
    ${overrides.head ?? ''}
  </head>
  <body>
    <div id="root"></div>
    <script data-marimo="true">
      Object.defineProperty(window, "__MARIMO_MOUNT_CONFIG__", {
        value: Object.freeze({
            "filename": "notebook.py",
            "version": "0.26.0",
            "serverToken": "token",
            "notebook": ${overrides.notebook ?? 'null'},
            "session": ${overrides.session ?? 'null'},
            "runtimeConfig": null,
            "pairConfig": {"hostEnabled": true}
        }),
      });
    </script>
  </body>
</html>`;
}

/** The frozen mount configuration of a page, read as the browser reads it. */
export function editorPageMountConfig(html: string): Record<string, unknown> {
	const start = html.indexOf('{', html.indexOf('{', html.indexOf('__MARIMO_MOUNT_CONFIG__')) + 1);
	let depth = 0;
	let quoted = false;
	for (let index = start; index < html.length; index++) {
		const char = html[index];
		if (quoted) {
			if (char === '\\') index++;
			else if (char === '"') quoted = false;
		} else if (char === '"') quoted = true;
		else if (char === '{') depth++;
		else if (char === '}' && --depth === 0)
			return z.record(z.string(), z.unknown()).parse(JSON.parse(html.slice(start, index + 1)));
	}
	throw new Error('No mount configuration');
}

/** A page template as a capture produces it, with a session slot and a relocatable base. */
export function editorPageTemplate(): string {
	return buildEditorPage({
		html: servedEditorPage({ head: '<base href="/proxy/captured/" />' }),
		notebook: { version: '1', cells: [] },
		marimo_version: '0.26.0',
		source_sha256: '0'.repeat(64),
		base_url: '/proxy/captured',
	}).html;
}

/** The sidecar that a capture of `code` publishes. `html` is opaque to storage. */
export async function serializedEditorPage(code: string, html = '<html></html>'): Promise<string> {
	return JSON.stringify({ marimo_version: '0.26.0', source_sha256: await sha256Hex(code), html });
}

/** Every line written to the console, on any channel, until `restore`. */
export function captureConsole() {
	const lines: string[] = [];
	const spies = (['log', 'warn', 'error'] as const).map((channel) =>
		vi.spyOn(console, channel).mockImplementation((...args: unknown[]) => {
			lines.push(args.join(' '));
		}),
	);
	return { lines, restore: () => spies.forEach((spy) => spy.mockRestore()) };
}
