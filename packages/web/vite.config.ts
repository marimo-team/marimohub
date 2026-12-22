import path from 'node:path';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import { testTasks } from '@marimo-hub/vite-config';
import { defineConfig, lazyPlugins } from 'vite-plus';
import { precompress } from './precompress';
import { rejectChunkCycles } from './rejectChunkCycles';
import { devApiTarget, envPort, waitForDevApi } from './devProxy';

// Opt in only files whose imports do not require browser globals.
const nodeTests = [
	'scripts/notebookSeed.test.ts',
	'scripts/refresh-config-schemas.test.mjs',
	'src/precompress.test.ts',
	'src/rejectChunkCycles.test.ts',
	'src/devProxy.test.ts',
	'src/lib/{integrationBrowse,integrationNotebook,jobs,sessions,search,roles,git,time,listFilters}.test.ts',
	'src/lib/{errors,projectNamespaces,tagFieldValue}.test.ts',
	'src/components/WorkspaceBrowser/{workspacePreview,workspacePolicy}.test.ts',
	'src/components/form/schema-form/model.test.ts',
];

const webPort = envPort(process.env.WEB_PORT, 5175);
const apiTarget = devApiTarget(process.env);

// React SPA. The Cloudflare vite-plugin is intentionally absent — the SPA is a
// pure consumer of the /api/* surface and is served as static assets by whatever
// fronts the deployment (apps/server in Node, or Cloudflare in the reference).
export default defineConfig({
	base: './',
	// lazyPlugins: only loaded for dev/build/preview, not for `vp lint`/`vp fmt`.
	plugins: lazyPlugins(() => [
		react({ compiler: true }),
		tailwindcss(),
		rejectChunkCycles(),
		precompress(),
		{
			name: 'wait-for-dev-api',
			apply: (_, { command, mode }) => command === 'serve' && mode !== 'test',
			async configureServer(server) {
				server.config.logger.info(`Waiting for the development API at ${apiTarget}...`);
				const closing = new AbortController();
				server.httpServer?.once('close', () => closing.abort());
				try {
					await waitForDevApi(apiTarget, 60_000, closing.signal);
				} catch (err) {
					// A slow cold boot (first seed, dependency install) should not kill the
					// frontend: proxied /api requests fail until the server is up.
					server.config.logger.warn(
						`${err instanceof Error ? err.message : String(err)} Starting the frontend anyway.`,
					);
				}
			},
		},
	]),
	resolve: {
		alias: {
			'@': path.resolve(import.meta.dirname, './src'),
			// codemirror-sql maps its DuckDB dialect onto node-sql-parser's PostgreSQL
			// grammar, so ship the single-grammar build instead of the ~2.5 MB
			// all-dialects bundle.
			'node-sql-parser': 'node-sql-parser/build/postgresql',
		},
	},
	server: {
		port: webPort,
		strictPort: true,
		open: true,
		// Proxy API calls to the local Node server (apps/server) so the SPA dev
		// server can reach the /api/* surface during development.
		proxy: {
			'^/(manifest\\.webmanifest|apple-touch-icon\\.png)$': {
				target: apiTarget,
				changeOrigin: false,
			},
			...Object.fromEntries(
				['/api', '/proxy', '/surface-proxy'].map((prefix) => [
					prefix,
					{
						target: apiTarget,
						// Rewriting Host would make it differ from Origin and trip the CSRF guard.
						changeOrigin: false,
						ws: true,
					},
				]),
			),
		},
	},
	build: {
		outDir: 'dist',
		rolldownOptions: {
			output: {
				codeSplitting: {
					groups: [
						// Keep shared route helpers together without pulling page-specific code into startup.
						{
							name: 'shared',
							test: /packages\/web\/src\/(?:api|hooks|lib|context)\//,
							minShareCount: 3,
						},
						{
							name: 'icons',
							test: /node_modules\/lucide-react\//,
							includeDependenciesRecursively: false,
						},
					],
				},
			},
		},
	},
	// Cached build task: `output` archives/restores dist/ on a hit (a script can't).
	run: {
		tasks: {
			...testTasks,
			dev: {
				command: 'vp dev',
				cache: { untrackedEnv: ['DEV_HOST', 'PORT', 'WEB_PORT'] },
			},
			build: { command: 'vp build', cache: { output: ['dist/**'] } },
		},
	},
	test: {
		pool: 'threads',
		projects: [
			{
				extends: true,
				test: {
					name: 'node',
					environment: 'node',
					include: nodeTests,
				},
			},
			{
				extends: true,
				test: {
					name: 'dom',
					environment: 'jsdom',
					setupFiles: ['./src/test/setup.ts'],
					include: ['src/**/*.test.{ts,tsx}'],
					exclude: nodeTests,
				},
			},
		],
		// The root config excludes this package from its coverage run (the `@/`
		// aliases only resolve under this config), so the settings live here.
		coverage: {
			provider: 'v8',
			reporter: ['text', 'html'],
			include: ['src/**/*.{ts,tsx}'],
			exclude: [
				'src/**/*.test.{ts,tsx}',
				'src/**/*.testWorld.tsx',
				'src/test/**',
				'src/main.tsx',
				'src/**/*.d.ts',
			],
		},
	},
});
