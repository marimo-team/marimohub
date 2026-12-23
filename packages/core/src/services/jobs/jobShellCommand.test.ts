import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { JobParametersSchema } from '../../schema';
import { makeFakeSandbox } from '../../testing';
import { shellQuote } from '../runtime/shell';
import { jobShellCommand, parseExitCode } from './JobRunner';
import { runnerFixture } from './liveRunner.fixture';

const exec = promisify(execFile);
let root: string;
beforeEach(async () => {
	root = await mkdtemp(join(tmpdir(), 'job shell-'));
});
afterEach(async () => {
	await rm(root, { recursive: true, force: true });
});

// Simulate 59 seconds spent in launch and execution. Enforce the last second
// after HTML is ready, independently of Python startup speed on the test host.
const nearDeadline = String.raw`
date() { echo $(( $(command date +%s) - 59 )); }
timeout() {
    [ "$3" = 60 ] || return 125
    shift 3
    python3 -c '
import os, signal, subprocess, sys, time
p = subprocess.Popen(sys.argv[1:], start_new_session=True)
while p.poll() is None and not os.path.exists("__marimo__/job_output.html"):
    time.sleep(0.01)
try:
    sys.exit(p.wait(timeout=1))
except subprocess.TimeoutExpired:
    os.killpg(p.pid, signal.SIGKILL)
    p.wait()
    sys.exit(124)
' "$@"
}
`;

it.each([0, 1])(
	'preserves export exit %i with one second left and stalled captures',
	async (code) => {
		const fixture = `${runnerFixture}
def stall(*args):
    threading.Event().wait()
Capture.stream = Capture.publish = stall
follower = Follower({"url":"http://host","token":"private"}, "nb")
with Capture(follower, Path("events"), "events"):
    with Capture(follower, Path("snapshot"), "snapshot"):
        Path("__marimo__/job_output.html").write_text("exported")
sys.exit(${code})`;
		const command = await jobShellCommand(
			makeFakeSandbox().instance,
			root,
			`python3 -c ${shellQuote(fixture)}`,
			{ timeout_seconds: 60, live: { workdir: root } },
		);
		const { stdout } = await exec('sh', ['-c', nearDeadline + command], { timeout: 10000 });
		expect(await readFile(join(root, '__marimo__/job_output.html'), 'utf8')).toBe('exported');
		expect(parseExitCode(stdout)).toBe(code);
		expect(stdout).toContain(`${code} exit`);
	},
);

it('runs maximum-size parameters from a private script and removes it before launch', async () => {
	const parameters = Object.fromEntries(
		Array.from({ length: 32 }, (_, index) => [`p${index}`, "é'$\n".repeat(1024)]),
	);
	const { instance } = makeFakeSandbox();
	await mkdir(join(root, '__marimo__'));
	instance.exec = async (cmd) => ({ success: true, ...(await exec('sh', ['-c', cmd])) });
	instance.writeFiles = async (files) => {
		for (const file of files) {
			expect((await stat(dirname(file.path))).mode & 0o777).toBe(0o700);
			await writeFile(file.path, file.content);
		}
	};
	const program =
		'import json, sys, pathlib; assert not pathlib.Path("__marimo__/.job-command/run.sh").exists(); print(json.dumps(sys.argv[1:]))';
	const command = await jobShellCommand(instance, root, `python3 -c ${shellQuote(program)}`, {
		timeout_seconds: 60,
		parameters: JobParametersSchema.parse(parameters),
	});
	expect(Buffer.byteLength(command)).toBeLessThan(128 * 1024);
	expect(command).not.toContain('é');
	const { stdout } = await exec('sh', ['-c', command]);
	expect(parseExitCode(stdout)).toBe(0);
	expect(JSON.parse(stdout.split('\n')[0])).toEqual([
		'--',
		...Object.entries(parameters).flatMap(([key, value]) => [`--${key}`, value]),
	]);
});

it('does not stage a command if its private directory cannot be created', async () => {
	const { instance, calls } = makeFakeSandbox({
		execResult: { success: false, stdout: '', stderr: 'private', error: { code: 'SPAWN_FAILED' } },
	});
	await expect(
		jobShellCommand(instance, root, 'echo', {
			timeout_seconds: 60,
			parameters: { p: "'".repeat(4096), q: "'".repeat(4096) },
		}),
	).rejects.toThrow('Could not prepare private job command directory');
	expect(calls.writeFiles).toHaveLength(0);
});

it.each([124, 137])('distinguishes a real exit %i from the wrapper timeout', async (code) => {
	const command = await jobShellCommand(makeFakeSandbox().instance, root, `sh -c 'exit ${code}'`, {
		timeout_seconds: 60,
	});
	const run = async (timeout: string) =>
		(await exec('sh', ['-c', `timeout() { ${timeout}; }\n${command}`])).stdout;
	expect(await run('shift 3; "$@"')).toContain(`${code} exit`);
	expect(await run(`return ${code}`)).toContain(`${code} timeout`);
});

it('preserves quoted inline arguments when timeout is unavailable', async () => {
	const { instance, calls } = makeFakeSandbox();
	const value = "O'Brien $(exit 1)\n$HOME";
	const command = await jobShellCommand(instance, root, "printf '%s\\n'", {
		timeout_seconds: 60,
		parameters: { label: value },
	});
	const { stdout } = await exec('sh', ['-c', `command() { return 1; }\n${command}`]);
	expect(stdout).toContain(`--\n--label\n${value}\n`);
	expect(parseExitCode(stdout)).toBe(0);
	expect(calls.writeFiles).toHaveLength(0);
});
