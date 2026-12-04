import { spawnSync } from 'node:child_process';

const allowedAdvisories = new Map([
	['GHSA-qwww-vcr4-c8h2', 'React Router unstable RSC APIs are not used by the marimohub SPA.'],
	[
		'GHSA-xcx6-jx8p-x3h5',
		'Azure Identity passes only the auth code to MSAL, matching the advisory workaround. marimohub does not use authorization-code credentials.',
	],
]);

const vp = process.platform === 'win32' ? 'vp.exe' : 'vp';
const result = spawnSync(vp, ['pm', 'audit', '--', '--prod', '--json'], { encoding: 'utf8' });
if (result.error) throw result.error;

function failScan(message) {
	process.stderr.write(`Production dependency audit failed: ${message}\n`);
	if (result.stderr) process.stderr.write(result.stderr);
	process.exit(1);
}

if (result.signal) failScan(`scanner terminated by ${result.signal}`);
if (result.status !== 0 && result.status !== 1)
	failScan(`scanner exited with status ${result.status}`);

function isRecord(value) {
	return value !== null && typeof value === 'object' && !Array.isArray(value);
}

let report;
try {
	report = JSON.parse(result.stdout);
} catch {
	failScan('invalid scanner JSON');
}

if (!isRecord(report) || 'error' in report) {
	failScan(report?.error?.message || 'scanner returned an error report');
}
if (!isRecord(report.advisories)) failScan('missing or invalid advisory map');

const advisories = Object.values(report.advisories);
const severities = ['low', 'moderate', 'high', 'critical'];
const counts = report.metadata?.vulnerabilities;
if (!isRecord(counts)) failScan('missing vulnerability counts');

function hasText(value) {
	return typeof value === 'string' && value.length > 0;
}

const reportedSeverities = new Set();
for (const advisory of advisories) {
	if (
		!isRecord(advisory) ||
		!severities.includes(advisory.severity) ||
		!hasText(advisory.github_advisory_id) ||
		!hasText(advisory.title)
	) {
		failScan('invalid advisory');
	}
	reportedSeverities.add(advisory.severity);
}
for (const level of severities) {
	const count = counts[level];
	if (!Number.isSafeInteger(count) || count < 0) failScan('invalid vulnerability counts');
	if (reportedSeverities.has(level) !== count > 0) {
		failScan(`inconsistent ${level} vulnerability count`);
	}
}
// pnpm exits 1 for a completed JSON audit with findings, including allowed advisories.
if (result.status !== (advisories.length > 0 ? 1 : 0))
	failScan('scanner status disagrees with report');

for (const { github_advisory_id: id, severity, title } of advisories) {
	const reason = allowedAdvisories.get(id);
	if (reason) {
		process.stdout.write(`Allowed ${id}: ${reason}\n`);
	} else if (severity === 'high' || severity === 'critical') {
		process.stderr.write(`${severity.toUpperCase()} ${id}: ${title}\n`);
		process.exitCode = 1;
	}
}

if (!process.exitCode) {
	process.stdout.write('No unapproved high or critical production dependency advisories.\n');
}
