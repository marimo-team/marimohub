import { parse } from 'smol-toml';
import { isSafeWorkspacePath } from '../../../integrations/remoteWorkspace';
import { asRecord } from '../../../internal/validation';
import { inlineScriptToml } from '../../runtime/pep723';
import { z } from 'zod';
import { defineIntegration } from '../sdk';

function relativePath(value: unknown) {
	if (typeof value !== 'string' || value.startsWith('/') || value.startsWith('~')) return;
	const path = value
		.split('/')
		.filter((part) => part && part !== '.')
		.join('/');
	return isSafeWorkspacePath(path) ? path : undefined;
}

function studioConfig(toml?: string) {
	if (!toml?.includes('marimo-studio')) return;
	try {
		return asRecord(asRecord(parse(toml).tool)?.['marimo-studio']);
	} catch {
		// An incomplete metadata edit must not prevent saving the notebook.
		return;
	}
}

export async function studioViewRoot(
	entryNotebook: string,
	code: string,
	deps?: string,
	readProject?: (path: string) => Promise<string | undefined>,
) {
	const dir = entryNotebook.slice(0, entryNotebook.lastIndexOf('/') + 1);
	const inline = studioConfig(inlineScriptToml(code));
	let base = dir;
	let custom = inline?.view_root;
	if (!inline) {
		while (true) {
			const project = studioConfig(base ? await readProject?.(`${base}pyproject.toml`) : deps);
			if (relativePath(project?.notebook) === entryNotebook.slice(base.length)) {
				custom = project?.view_root;
				break;
			}
			if (!base) break;
			base = base.slice(0, base.lastIndexOf('/', base.length - 2) + 1);
		}
	}
	if (custom === undefined) {
		const stem = entryNotebook.slice(dir.length).replace(/\.[^.]+$/, '');
		return `${dir}studio/${stem}`;
	}
	const path = relativePath(custom);
	return path && `${base}${path}`;
}

export const marimoStudio = defineIntegration({
	kind: 'marimo_studio',
	title: 'marimo Studio (experimental)',
	description:
		'Add Studio reports, apps, and presentations. Local notebooks automatically version their Studio view folder (studio/<notebook>/ or view_root). Readers can access all files there, including hidden files. Tracking continues after disabling Studio. Restart sessions after changes.',
	category: 'other',
	brand: { color: '#14B8A6' },
	schemaVersion: 1,
	configSchema: z.strictObject({
		version: z
			.string()
			.regex(/^\d+\.\d+\.\d+$/)
			.max(32)
			.refine((value) => value.trim() === value)
			.default('0.4.2')
			.meta({
				description:
					'Studio 0.4.2 requires marimo 0.25.2 in the sandbox image. Check compatibility before enabling Studio.',
			}),
		deno: z.boolean().default(true).meta({
			description: 'Include Deno for React, Svelte, Reveal.js, and Notebook Kit views.',
		}),
		typst: z.boolean().default(false).meta({ description: 'Include Typst for report views.' }),
	}),
	uiHints: {
		deno: { order: 1 },
		typst: { order: 2 },
		version: {
			order: 3,
			group: 'Compatibility',
			docs_url: 'https://marimo-team.github.io/marimo-studio/reference/compatibility',
		},
	},
	render({ config }) {
		const extras = [config.deno ? 'deno' : '', config.typst ? 'typst' : ''].filter(Boolean);
		const suffix = extras.length > 0 ? `[${extras.join(',')}]` : '';
		return {
			workspaceLoadMode: 'copy-only',
			watch: true,
			runtimePackages: [
				`marimo-studio${suffix}==${config.version}`,
				// Studio 0.4.1 imports marimo_export.manifest, removed in marimo-export 0.3.
				...(config.version === '0.4.1' ? ['marimo-export==0.2.2'] : []),
			],
		};
	},
});
