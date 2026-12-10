import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';

await test('new Kubernetes metadata keys use hub.marimo.io', () => {
	const legacyKeys = new Set([
		'integration-secret',
		'notebook-id',
		'notebook-title',
		'project-id',
		'sandbox-id',
		'sandbox-name',
	]);
	const keyPattern = 'marimohub[.]io/[[:alnum:]]([[:alnum:]_.-]*[[:alnum:]])?';
	const matches = spawnSync('git', ['grep', '--untracked', '-I', '-n', '-o', '-E', keyPattern], {
		cwd: new URL('../', import.meta.url),
		encoding: 'utf8',
	});
	if (matches.error) throw matches.error;
	if (matches.status === 1) return;
	assert.equal(matches.status, 0, matches.stderr);

	const unexpected = matches.stdout
		.trimEnd()
		.split('\n')
		.filter((line) => !legacyKeys.has(line.slice(line.lastIndexOf('/') + 1)));
	assert.equal(unexpected.length, 0, `Use hub.marimo.io for new keys:\n${unexpected.join('\n')}`);
});
