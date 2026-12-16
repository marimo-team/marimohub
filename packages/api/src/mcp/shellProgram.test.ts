import { spawnSync } from 'node:child_process';
import { mkdtempSync, openSync, closeSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import { expect, it } from 'vitest';
import { MAX_EXECUTE_CODE_BYTES } from './server';
import { shellProgram } from './shellProgram';

it('passes multiline commands to Bash verbatim and preserves output on failure', () => {
	const command = `items=('first item' 'second item')
printf '%s' "\${items[1]}"
echo 'failure details' >&2
exit 17`;
	const run = spawnSync('python3', ['-c', shellProgram(command, 5)], { encoding: 'utf8' });
	expect(run.status).toBe(1);
	expect(run.stdout).toBe('second item');
	expect(run.stderr).toContain('failure details');
	expect(run.stderr).toContain('Bash exited with status 17');
});

it('runs a script at the MCP byte limit with stdin at EOF', () => {
	const command = 'if read -r input; then exit 1; fi\nprintf done\n#'.padEnd(
		MAX_EXECUTE_CODE_BYTES,
		'x',
	);
	const run = spawnSync('python3', ['-'], {
		input: shellProgram(command, 5),
		encoding: 'utf8',
		timeout: 10_000,
	});
	expect(run.status).toBe(0);
	expect(run.stdout).toBe('done');
});

it('flushes progress before the command exits and preserves a split UTF-8 character', () => {
	const directory = mkdtempSync(join(tmpdir(), 'shell-progress-'));
	const path = join(directory, 'progress');
	const fd = openSync(path, 'w');
	try {
		const command = String.raw`printf 'started\360'
while [[ ! -s "$PROGRESS" ]]; do sleep 0.02; done
printf '\237\230\200'`;
		const run = spawnSync('python3', ['-c', shellProgram(command, 2)], {
			env: { ...process.env, PROGRESS: path },
			stdio: ['ignore', fd, 'pipe'],
			timeout: 5_000,
		});
		expect(run.status).toBe(0);
		expect(readFileSync(path, 'utf8')).toBe('started😀');
	} finally {
		closeSync(fd);
		rmSync(directory, { recursive: true, force: true });
	}
});

it('times out when a descendant holds the output pipes after Bash exits', () => {
	const run = spawnSync('python3', ['-c', shellProgram('echo started; sleep 30 & exit 0', 1)], {
		encoding: 'utf8',
		timeout: 5_000,
	});
	expect(run.status).toBe(1);
	expect(run.stdout).toBe('started\n');
	expect(stripVTControlCharacters(run.stderr)).toContain('TimeoutError: Bash command timed out');
});
