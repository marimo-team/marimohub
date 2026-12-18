import { z } from 'zod';
import { defineIntegration } from '../sdk';

export const marimoStudio = defineIntegration({
	kind: 'marimo_studio',
	title: 'marimo Studio (experimental)',
	description:
		'Add Studio reports, apps, and presentations to notebook sessions. View files require workspace persistence or a Git commit. Restart sessions after changes.',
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
