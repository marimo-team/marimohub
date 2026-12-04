import { readdirSync, readFileSync } from 'node:fs';
import { relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * The dependency rule (see AGENTS.md) is stated as a review criterion, which
 * let `smol-toml` and `yaml` land without the documented list being updated.
 * Encode it instead: core may depend only on generic, side-effect-free
 * utilities — never a vendor SDK, an adapter package, or anything that performs
 * I/O — so the domain stays swappable across providers.
 *
 * Adding an entry here is a deliberate architectural decision, not a fix for a
 * red test. A dependency that *reaches* something belongs behind a port.
 */
const ALLOWED_DEPENDENCIES = new Set([
	// Only through the framework-free subpaths checked below: `./bridge` (zod schemas and the
	// sandbox-side Python client source) and `./retry-store` (the retry contract). Core never
	// imports the package root, which carries the Hono server.
	'@marimo-hub/host-protocol',
	// The vendor-neutral OTEL facades: pure and I/O-free, every call is a no-op
	// unless an entrypoint registers a provider (the SDK stays in apps/server).
	// `api` backs the tracing wrapper; `api-logs` backs the emitLogRecord bridge.
	'@opentelemetry/api',
	'@opentelemetry/api-logs',
	'better-all',
	// In-memory color conversion and contrast calculations shared by hub and notebook CSS.
	'colorjs.io',
	// Cron evaluation for notebook jobs: pure date math over `Intl`, zero deps,
	// and never scheduled (a `Cron` built without a callback starts no timer).
	'croner',
	// Pure in-memory (de)compression for workspace archive parsing — no I/O.
	'fflate',
	'parse5',
	'smol-toml',
	'tldts',
	'ulidx',
	'yaml',
	'zod',
]);

const pkg = JSON.parse(
	readFileSync(fileURLToPath(new URL('../package.json', import.meta.url)), 'utf8'),
) as { dependencies?: Record<string, string>; devDependencies?: Record<string, string> };

describe('@marimo-hub/core dependency rule', () => {
	it('depends only on vendor-free utilities', () => {
		expect(Object.keys(pkg.dependencies ?? {}).sort()).toEqual([...ALLOWED_DEPENDENCIES].sort());
	});

	it('imports the host protocol library only through its framework-free subpaths', () => {
		const allowed = new Set([
			'@marimo-hub/host-protocol/bridge',
			'@marimo-hub/host-protocol/retry-store',
		]);
		const root = import.meta.dirname;
		const offending: string[] = [];
		for (const entry of readdirSync(root, { recursive: true, withFileTypes: true })) {
			if (!entry.isFile() || !entry.name.endsWith('.ts')) continue;
			const file = `${entry.parentPath}/${entry.name}`;
			for (const match of readFileSync(file, 'utf8').matchAll(
				/from\s+'(@marimo-hub\/host-protocol[^']*)'/g,
			)) {
				if (!allowed.has(match[1])) offending.push(`${relative(root, file)}: ${match[1]}`);
			}
		}
		expect(offending).toEqual([]);
	});

	it('never depends on a sibling adapter package', () => {
		const siblings = [
			...Object.keys(pkg.dependencies ?? {}),
			...Object.keys(pkg.devDependencies ?? {}),
		].filter((d) => /^@marimo-hub\/(storage|compute|auth|secrets|credentials)-/.test(d));
		expect(siblings).toEqual([]);
	});
});
