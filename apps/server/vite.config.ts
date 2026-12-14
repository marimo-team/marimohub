import { fileURLToPath } from 'node:url';
import { testTasks, vitestTaskCache, vpTest } from '@marimo-hub/vite-config';
import { defineConfig } from 'vite-plus';
import { DUCKDB_EXTENSION_MANIFEST } from '../../packages/duckdb-wasm-runtime/src/extensionManifest';

const durabilityTest = 'src/captureDurability.test.ts';

// Bundle the Node server into a self-contained dist/index.mjs. Workspace packages
// are source-only (their exports point at src/*.ts), so they MUST be bundled;
// the npm runtime deps are bundled too so the runtime image needs no node_modules.
export default defineConfig({
	// Cached build task: `output` archives/restores dist/ on a hit (a script can't).
	run: {
		tasks: {
			'test:focused': testTasks['test:vitest'],
			'test:durability': {
				command: `${vpTest} run ${durabilityTest} --configLoader=runner --pool=threads --no-fsModuleCache`,
				cache: vitestTaskCache,
			},
			'test:vitest': {
				dependsOn: ['test:durability'],
				command: `${vpTest} --exclude ${durabilityTest}`,
				cache: vitestTaskCache,
			},
			dev: {
				command: 'tsx watch --env-file-if-exists=.env src/dev.ts',
				cache: { untrackedEnv: ['PORT', 'MARIMOHUB_*', 'OTEL_*'] },
			},
			build: { command: 'vp pack', cache: { output: ['dist/**'] } },
		},
	},
	pack: {
		entry: [
			'src/index.ts',
			'src/duckdbWorker.ts',
			'src/postgresWorker.ts',
			'src/catalog-recovery.ts',
			'src/metadata-migrate-schema.ts',
			'src/metadata-inspect.ts',
			'src/metadata-transfer.ts',
			'src/metadata-activate.ts',
			'src/session-index-rebuild.ts',
			'src/project-access-rebuild.ts',
		],
		platform: 'node',
		format: ['esm'],
		dts: false,
		// ws, node-fetch and pg probe for optional native packages with a guarded
		// require(). Left unresolved, those become bare require() calls that Node
		// resolves through every ancestor node_modules directory of wherever the
		// bundle runs. Point them at a stub that throws so the fallback is taken.
		alias: Object.fromEntries(
			['bufferutil', 'utf-8-validate', 'encoding', 'pg-native'].map((name) => [
				name,
				fileURLToPath(new URL('./src/unavailableOptionalDependency.cjs', import.meta.url)),
			]),
		),
		deps: {
			alwaysBundle: [
				/^@marimo-hub\//,
				/^@modelcontextprotocol\//,
				/^hono/,
				/^hono-rate-limiter$/,
				/^@hono\//,
				/^pkce-challenge$/,
				/^zod-to-json-schema$/,
				/^ajv(-formats)?$/,
				/^json-schema-typed$/,
				/^jose$/,
				/^oauth4webapi$/,
				// ofetch + its (pure-JS) deps must be bundled — the runtime image ships
				// no node_modules, so externalizing them crashes adapters that use it.
				/^ofetch$/,
				/^node-fetch-native$/,
				/^destr$/,
				/^ufo$/,
				/^ulidx$/,
				/^croner$/,
				// Match subpath imports too (zod/v3, zod/v4) — the ai SDK imports them.
				/^zod(\/|$)/,
				/^nodemailer$/,
				// better-all (pure-JS, used by core's provisioning graph) must be
				// bundled — the runtime image ships no node_modules.
				/^better-all$/,
				// fflate (pure-JS zip, used by the workspace-download route) must be
				// bundled — the runtime image ships no node_modules.
				/^fflate$/,
				// OpenTelemetry (pure-JS + node built-ins) must be bundled — the runtime
				// image ships no node_modules.
				/^@opentelemetry\//,
				/^@aws-sdk\//,
				/^@azure\//,
				/^@kubernetes\//,
				// The CoreWeave Sandbox SDK and its (pure-JS) gRPC/protobuf
				// deps must be bundled too — the runtime image ships no node_modules,
				// so externalizing them crashes the `coreweave` compute backend at
				// boot with ERR_MODULE_NOT_FOUND '@coreweave/cwsandbox'.
				/^@coreweave\//,
				/^@grpc\//,
				/^@protobuf-ts\//,
			],
		},
		copy: [
			{
				from: '../../packages/duckdb-wasm-runtime/node_modules/@duckdb/duckdb-wasm/dist/duckdb-eh.wasm',
				to: 'dist',
			},
			...Object.values(DUCKDB_EXTENSION_MANIFEST).map(({ file }) => ({
				from: `../../packages/duckdb-wasm-runtime/assets/extensions/${file}`,
				to: 'dist',
			})),
		],
	},
});
