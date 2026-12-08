import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';

await test('enforces runtime and adapter imports at workspace boundaries', (t) => {
	const root = resolve(import.meta.dirname, '..');
	const fixture = mkdtempSync(join(tmpdir(), 'hub-lint-'));
	t.after(() => rmSync(fixture, { recursive: true, force: true }));
	copyFileSync(join(root, 'vite.config.ts'), join(fixture, 'vite.config.ts'));
	symlinkSync(join(root, 'node_modules'), join(fixture, 'node_modules'), 'junction');
	writeFileSync(join(fixture, 'package.json'), JSON.stringify({ private: true, type: 'module' }));

	const postgres = '@marimo-hub/postgres-runtime';
	const restricted = [
		postgres,
		`${postgres}/node`,
		'@marimo-hub/duckdb-wasm-runtime/worker',
		'@marimo-hub/storage-s3',
	];
	const cases = [
		{ file: 'packages/core/src/probe.ts', denied: restricted, allowed: [] },
		{ file: 'packages/api/src/probe.ts', denied: restricted, allowed: [] },
		{ file: 'packages/web/src/probe.ts', denied: [`${postgres}/node`], allowed: [] },
		{
			file: 'packages/storage-s3/src/probe.ts',
			denied: [`${postgres}/node`, '@marimo-hub/core/ports'],
			allowed: ['@marimo-hub/core/ports/bucket'],
		},
		{ file: 'packages/config/src/probe.ts', denied: [], allowed: restricted },
		{ file: 'apps/server/src/probe.ts', denied: [`${postgres}/worker`], allowed: [] },
		{ file: 'apps/server/src/postgresWorker.ts', denied: [], allowed: [`${postgres}/worker`] },
	];
	for (const { file, denied, allowed } of cases) {
		const path = join(fixture, file);
		mkdirSync(dirname(path), { recursive: true });
		writeFileSync(path, [...denied, ...allowed].map((name) => `import '${name}';\n`).join(''));
	}

	const hook = 'packages/web/src/hook.ts';
	writeFileSync(
		join(fixture, hook),
		"import { useState } from 'react';\nexport function useExample(enabled) { if (enabled) useState(0); }\n",
	);
	const files = [...cases.map(({ file }) => file), hook];
	const result = spawnSync(
		process.execPath,
		[join(root, 'node_modules/vite-plus/bin/vp'), 'lint', '-f', 'json', ...files],
		{
			cwd: fixture,
			encoding: 'utf8',
		},
	);
	assert.equal(result.status, 1, result.stderr || result.stdout);
	const report = JSON.parse(result.stdout);
	assert.equal(report.number_of_files, files.length);
	assert.ok(
		report.diagnostics.some(
			(d) => d.code === 'react-hooks(rules-of-hooks)' && d.filename.replaceAll('\\', '/') === hook,
		),
	);
	for (const { file, denied } of cases) {
		const lines = report.diagnostics
			.filter(
				(d) =>
					d.code === 'eslint(no-restricted-imports)' && d.filename.replaceAll('\\', '/') === file,
			)
			.map((d) => d.labels[0].span.line);
		assert.deepEqual(new Set(lines), new Set(denied.map((_, index) => index + 1)), file);
	}
});
