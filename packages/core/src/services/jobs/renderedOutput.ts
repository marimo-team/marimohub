import { parse } from 'parse5';
import type { DefaultTreeAdapterTypes } from 'parse5';
import { z } from 'zod';
import { isRecord } from '../../internal/validation';
import { MARIMO_VERSION_PATTERN, parseHttpUrl } from '../../url';

const identity = z.object({
	id: z.string().min(1),
	code_hash: z.string().nullish(),
});

export const displayConfig = z
	.object({
		column: z.number().nullable().default(null),
		disabled: z.boolean().default(false),
		expand_output: z.boolean().default(false),
	})
	.prefault({})
	.transform((config) => ({ ...config, hide_code: true }));

const cell = identity.extend({ config: displayConfig });
const session = z.object({
	version: z.literal('1'),
	cells: z.array(identity.extend({ outputs: z.array(z.unknown()) })),
});

const MIME_BUNDLE = 'application/vnd.marimo+mimebundle';
const dimensions = z.object({
	width: z.number().int().positive(),
	height: z.number().int().positive(),
});

function isDisplayEntry(mime: string, value: unknown) {
	if (
		/^application\/(?:json|vnd\.vega(?:lite)?\.v\d+\+json|vnd\.jupyter\.widget-view\+json)$/.test(
			mime,
		)
	)
		return true;
	return (
		typeof value === 'string' &&
		(/^(?:image|video|audio)\/[\w.+-]+$/.test(mime) ||
			/^text\/(?:plain|html|markdown|latex|csv)$/.test(mime))
	);
}

// Marimo wraps retina images and their display dimensions in a JSON string.
// Keep only leaf media so nested bundles cannot carry unfiltered diagnostics.
function displayBundle(value: string): string | undefined {
	let bundle: unknown;
	try {
		bundle = JSON.parse(value);
	} catch {
		return;
	}
	if (!isRecord(bundle)) return;
	const projected: Record<string, unknown> = {};
	const sizes: Record<string, z.infer<typeof dimensions>> = {};
	const metadata = bundle.__metadata__;
	for (const [mime, data] of Object.entries(bundle)) {
		if (!isDisplayEntry(mime, data)) continue;
		projected[mime] = data;
		if (mime.startsWith('image/') && isRecord(metadata)) {
			const size = dimensions.safeParse(metadata[mime]);
			if (size.success) sizes[mime] = size.data;
		}
	}
	if (Object.keys(projected).length === 0) return;
	if (Object.keys(sizes).length > 0) projected.__metadata__ = sizes;
	return JSON.stringify(projected);
}

function displayValue(mime: string, value: unknown): unknown {
	if (mime === MIME_BUNDLE && typeof value === 'string') return displayBundle(value);
	return isDisplayEntry(mime, value) ? value : undefined;
}

export const displayMedia = z
	.object({ mimetype: z.string(), data: z.string() })
	.transform(({ mimetype, data }, ctx) => {
		const projected = displayValue(mimetype, data);
		if (typeof projected === 'string') return { mimetype, data: projected };
		ctx.addIssue({ code: 'custom', message: 'Unsupported display media' });
		return z.NEVER;
	});

const mount = z.object({
	version: z.string().regex(new RegExp(`^${MARIMO_VERSION_PATTERN}$`)),
	notebook: z.object({ version: z.literal('1'), cells: z.array(cell) }),
	appConfig: z.object({ width: z.enum(['compact', 'medium', 'full']).optional() }).optional(),
	session: session.nullable(),
});

function displayOutput(output: unknown) {
	const data: Record<string, unknown> = {};
	if (isRecord(output) && output.type === 'data' && isRecord(output.data)) {
		for (const [mime, value] of Object.entries(output.data)) {
			const projected = displayValue(mime, value);
			if (projected !== undefined) data[mime] = projected;
		}
	}
	if (Object.keys(data).length === 0) data['text/plain'] = 'Output unavailable';
	return { type: 'data', data };
}

function rendererAsset(value: string | undefined): value is string {
	if (!value) return false;
	const parsed = parseHttpUrl(value);
	return parsed.ok && !parsed.url.search && !parsed.url.hash;
}

// Exports also carry source outside the mount. Only reuse renderer assets and validated data.
function readMount(html: string) {
	const pending: DefaultTreeAdapterTypes.Node[] = [parse(html)];
	const styles: string[] = [];
	let moduleUrl: string | undefined;
	let config: z.infer<typeof mount> | undefined;
	while (pending.length > 0) {
		const node = pending.pop()!;
		if ('childNodes' in node) for (const child of node.childNodes) pending.push(child);
		if (!('tagName' in node)) continue;
		const attr = (name: string) => node.attrs.find((a) => a.name === name)?.value;
		if (node.tagName === 'link' && attr('rel') === 'stylesheet') {
			const href = attr('href');
			if (rendererAsset(href)) styles.push(href);
		}
		if (node.tagName !== 'script') continue;
		if (attr('type') === 'module' && attr('src')) {
			if (moduleUrl) return null;
			moduleUrl = attr('src');
		}
		const text = node.childNodes[0];
		if (!text || !('value' in text)) continue;
		const match =
			/^\s*Object\.defineProperty\(window,\s*["']__MARIMO_MOUNT_CONFIG__["'],\s*\{\s*value:\s*Object\.freeze\((\{.*\})\)(?=\s*[,}])/s.exec(
				text.value,
			);
		if (!match) continue;
		if (config) return null;
		try {
			config = mount.safeParse(JSON.parse(match[1])).data;
		} catch {
			return null;
		}
		if (!config) return null;
	}
	if (!config || !rendererAsset(moduleUrl)) return null;
	return { ...config, moduleUrl, styles: styles.reverse() };
}

export function renderedRunHtml(
	html: string,
	follow?: { url: string; token: string },
): string | null {
	const parsed = readMount(html);
	if (!parsed || (!follow && !parsed.session)) return null;
	const { version, notebook, session: saved, appConfig, moduleUrl, styles } = parsed;
	// Match revisions before replacing source hashes with cell ids for the frontend join.
	const hashes = new Map(notebook.cells.map(({ id, code_hash }) => [id, code_hash]));
	if (hashes.size !== notebook.cells.length) return null;
	if (saved && new Set(saved.cells.map((cell) => cell.id)).size !== saved.cells.length) return null;
	const serverToken = follow ? '' : 'static';
	const options = {
		filename: 'output.py',
		cwd: '',
		lspWorkspace: null,
		mode: 'read',
		version,
		serverToken,
		config: { server: { transport: 'sse' } },
		configOverrides: {},
		appConfig: appConfig ?? {},
		layout: null,
		view: { showAppCode: false },
		notebook: {
			version: '1',
			metadata: { marimo_version: version },
			cells: notebook.cells.map(({ id, config }) => ({
				id,
				code: '',
				name: '_',
				code_hash: id,
				config,
			})),
		},
		session:
			follow || !saved
				? null
				: {
						version: '1',
						metadata: { marimo_version: version, script_metadata_hash: null },
						cells: saved.cells
							.filter(({ id, code_hash }) => hashes.has(id) && hashes.get(id) === code_hash)
							.map(({ id, outputs }) => ({
								id,
								code_hash: id,
								console: [],
								outputs: outputs.map(displayOutput),
							})),
					},
		runtimeConfig: follow ? [{ url: follow.url, authToken: follow.token }] : null,
	};
	const asset = (url: string) =>
		url.replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll('<', '&lt;');
	return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<marimo-filename hidden>output.py</marimo-filename>
<marimo-version data-version="${version}" hidden></marimo-version>
<marimo-server-token data-token="${serverToken}" hidden></marimo-server-token>
<marimo-user-config data-config="{}" hidden></marimo-user-config>
${styles
	.map((url) => `<link rel="stylesheet" title="marimo" crossorigin href="${asset(url)}">`)
	.join('\n')}
<script type="module" crossorigin src="${asset(moduleUrl)}"></script>
</head><body><div id="root"></div><script>
${follow ? '' : 'window.__MARIMO_STATIC__ = {files:{},modelNotifications:[]};'}
window.__MARIMO_MOUNT_CONFIG__ = ${JSON.stringify(options).replaceAll('<', '\\u003c')};
</script></body></html>`;
}
