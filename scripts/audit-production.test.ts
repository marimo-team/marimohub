import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const script = fileURLToPath(new URL('./audit-production.mjs', import.meta.url));
const success = 'No unapproved high or critical production dependency advisories.';
const counts = { info: 0, low: 0, moderate: 0, high: 0, critical: 0 };
const clean = { metadata: { vulnerabilities: counts }, advisories: {} };

describe.skipIf(process.platform === 'win32')('production audit CLI', () => {
	let bin: string;
	beforeAll(() => {
		bin = mkdtempSync(join(tmpdir(), 'audit-production-'));
		writeFileSync(
			join(bin, 'vp'),
			`#!/bin/sh
[ "$*" = "pm audit -- --prod --audit-level=low --json" ] || exit 2
printf '%s' "$SCANNER_OUTPUT"
if [ "$SCANNER_STATUS" = "signal" ]; then kill -TERM $$; fi
exit "$SCANNER_STATUS"
`,
			{ mode: 0o755 },
		);
	});
	afterAll(() => rmSync(bin, { recursive: true, force: true }));

	function run(report: unknown, status: number | 'signal') {
		return spawnSync(process.execPath, [script], {
			encoding: 'utf8',
			env: {
				...process.env,
				PATH: bin + delimiter + process.env.PATH,
				SCANNER_OUTPUT: typeof report === 'string' ? report : JSON.stringify(report),
				SCANNER_STATUS: String(status),
			},
		});
	}

	it.each([
		['registry failure', { error: { message: 'registry unreachable' } }, 1, 'registry unreachable'],
		['error alongside advisories', { ...clean, error: {} }, 0, 'error report'],
		['termination', clean, 'signal', 'SIGTERM'],
		['unexpected exit', clean, 2, 'status 2'],
		['failed exit with empty report', clean, 1, 'status disagrees'],
		['invalid JSON', 'truncated', 0, 'invalid scanner JSON'],
		['missing advisory map', { metadata: clean.metadata }, 0, 'advisory map'],
		['array advisory map', { ...clean, advisories: [] }, 0, 'advisory map'],
		['missing summary', { advisories: {} }, 0, 'vulnerability counts'],
		['missing severity', { ...clean, advisories: { 1: {} } }, 1, 'invalid advisory'],
		[
			'missing high advisory',
			{ ...clean, metadata: { vulnerabilities: { ...counts, high: 1 } } },
			0,
			'high vulnerability count',
		],
		[
			'only one of two high advisories returned',
			{
				metadata: { vulnerabilities: { ...counts, high: 2 } },
				advisories: {
					1: { severity: 'high', github_advisory_id: 'GHSA-xcx6-jx8p-x3h5', title: 'Allowed' },
				},
			},
			1,
			'high vulnerability count',
		],
	] as const)('fails on %s', (_name, report, status, message) => {
		const result = run(report, status);
		expect(result.status).toBe(1);
		expect(result.stderr).toContain(message);
		expect(result.stdout).not.toContain(success);
	});

	it('accepts a completed empty scan', () => {
		const result = run(clean, 0);
		expect(result.status).toBe(0);
		expect(result.stdout).toContain(success);
	});

	it('reports every blocking advisory alongside allowlisted findings', () => {
		const allowed = 'GHSA-xcx6-jx8p-x3h5';
		const result = run(
			{
				metadata: { vulnerabilities: { ...counts, high: 2, critical: 1 } },
				advisories: {
					1: { severity: 'high', github_advisory_id: 'first', title: 'First' },
					2: { severity: 'high', github_advisory_id: allowed, title: 'Allowed' },
					3: { severity: 'critical', github_advisory_id: 'last', title: 'Last' },
				},
			},
			1,
		);
		expect(result.status).toBe(1);
		expect(result.stdout).toContain(`Allowed ${allowed}`);
		expect(result.stdout).not.toContain(success);
		expect(result.stderr).toContain('HIGH first: First');
		expect(result.stderr).toContain('CRITICAL last: Last');
	});

	it.each([
		['high', 'GHSA-xcx6-jx8p-x3h5', 0],
		['moderate', 'unlisted', 0],
		['high', 'unlisted', 1],
		['critical', 'unlisted', 1],
	] as const)('applies the policy to %s %s', (severity, id, expectedStatus) => {
		const result = run(
			{
				metadata: { vulnerabilities: { ...counts, [severity]: 1 } },
				advisories: { 1: { severity, github_advisory_id: id, title: 'Example' } },
			},
			1,
		);
		expect(result.status).toBe(expectedStatus);
		if (expectedStatus === 0) {
			expect(result.stdout).toContain(success);
			if (severity === 'high') expect(result.stdout).toContain(`Allowed ${id}`);
		} else {
			expect(result.stderr).toContain(`${severity.toUpperCase()} ${id}: Example`);
			expect(result.stdout).not.toContain(success);
		}
	});
});
