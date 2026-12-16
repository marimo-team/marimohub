import {
	chmodSync,
	existsSync,
	mkdtempSync,
	mkdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	truncateSync,
	writeFileSync,
} from 'node:fs';
import { paths } from '../../paths';
import { execResult } from '../../ports/sandbox';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { expect, it, onTestFinished, vi } from 'vitest';
import { makeSession, uid } from '../../testing/fixtures';
import { makeFakeSandbox } from '../../testing/fakes';
import { MemoryBucket } from '../../testing/MemoryBucket';
import { runPythonCases } from '../../testing/pythonCases';
import { createNotebookId, createSessionId } from '../../ids';
import { AgentHistoryRecordSchema, NotebookAgentHistory } from './NotebookAgentHistory';
import { SessionService } from './SessionService';
import { sandboxWorkspaceLayout } from './workspaceLayout';
import { AGENT_HISTORY_PROGRAM } from './agentHistoryProgram';

const workspace = sandboxWorkspaceLayout('/workspace', '');

function temporaryDirectory() {
	const root = realpathSync(mkdtempSync(join(tmpdir(), 'agent-history-')));
	onTestFinished(() => rmSync(root, { recursive: true, force: true }));
	return root;
}

function claudeProject(home: string, cwd: string) {
	return join(home, '.claude/projects', cwd.replaceAll(/[^a-zA-Z0-9]/g, '-'));
}

async function runHistory(argv: string[], env?: Record<string, string>) {
	const [result] = await runPythonCases(AGENT_HISTORY_PROGRAM, [{ argv, env }]);
	return result;
}

it('restores only the same notebook and user and fences a displaced editor', async () => {
	const bucket = new MemoryBucket();
	const owner = makeSession({ editor_sandbox_sharing: 'exclusive' });
	const { instance } = makeFakeSandbox();
	const sessions = new SessionService(bucket);
	const history = new NotebookAgentHistory(bucket, sessions);
	const restore = async (session: typeof owner) => {
		await sessions.claimEditor(
			session.project_id,
			session.notebook_id,
			session.session_id,
			'exclusive',
		);
		await history.restoreAndClaim(session, instance, workspace);
	};
	const entries = { 'claude/example.jsonl': 'first\n' };
	const exec = vi
		.spyOn(instance, 'exec')
		.mockResolvedValue({ success: true, stdout: JSON.stringify(entries), stderr: '' });
	const write = vi.spyOn(instance, 'writeFiles');
	for (const ignored of [
		{ ...owner, editor_sandbox_sharing: 'shared' as const },
		{ ...owner, ephemeral: true },
		{ ...owner, isolated_editor: true as const },
	]) {
		await history.restoreAndClaim(ignored, instance, workspace);
		await history.save(ignored, instance, 'checkpoint');
	}
	expect((await bucket.list()).objects).toHaveLength(0);
	await restore(owner);
	await history.save(owner, instance, 'stop');
	for (const other of [{ user_id: uid('bob') }, { notebook_id: createNotebookId() }]) {
		await restore({ ...owner, ...other });
	}
	expect(write).not.toHaveBeenCalled();
	exec.mockResolvedValue({ success: true, stdout: '[]', stderr: '' });
	await restore({ ...owner, session_id: createSessionId() });
	expect(write.mock.calls[0]?.[0][0]?.content).toBe(JSON.stringify(entries));
	exec.mockClear();
	await history.save(owner, instance, 'checkpoint');
	await history.save({ ...owner, editor_sandbox_sharing: 'shared' }, instance, 'checkpoint');
	expect(exec).not.toHaveBeenCalled();
});

it('round-trips native transcripts into a fresh sandbox and filters credentials and incomplete turns', async () => {
	const root = temporaryDirectory();
	const id = '87654321-1234-4234-8234-123456789abc';
	const cwd = join(root, 'workspace');
	const replacement = join(root, 'next');
	const text = '{"type":"user","message":"hello\u2028world\u0085!"}\n';
	const turn = JSON.stringify({ type: 'turn_context', payload: { cwd } });
	const codexName = `2026/10/24/rollout-2026-10-24T15-16-17-${id}.jsonl`;
	const write = (path: string, content: string) => {
		mkdirSync(dirname(path), { recursive: true });
		writeFileSync(path, content);
	};
	const home = join(root, 'home');
	const args = (mode: string, dir: string, dest: string, payload = '') => [
		mode,
		dir,
		join(root, 'surface'),
		dest,
		payload,
		'/',
	];
	write(join(claudeProject(home, cwd), `${id}.jsonl`), `${text}{"unfinished"`);
	write(join(claudeProject(home, cwd), id, 'subagents', 'agent-456.jsonl'), text);
	write(join(home, '.claude', '.credentials.json'), 'secret');
	write(join(home, '.codex', 'auth.json'), 'secret');
	write(
		join(home, '.codex', 'sessions', codexName),
		`${JSON.stringify({ type: 'session_meta', payload: { id, cwd } })}\n${turn}\n${text}`,
	);
	const otherId = '12345678-1234-4234-8234-123456789abc';
	const otherFile = join(home, '.codex/sessions', codexName.replace(id, otherId));
	write(otherFile, `${JSON.stringify({ payload: { cwd: '/other', id: otherId } })}\n`);
	truncateSync(otherFile, 17 * 1024 * 1024);
	const otherRow = JSON.stringify({ id: otherId, thread_name: 'Other' });
	const savedRow = JSON.stringify({ id, thread_name: 'Demo\u2028title' });
	const paddedRow = `${otherRow.padEnd(4096)}\n`;
	const unrelatedRows = paddedRow.repeat(Math.ceil((17 * 1024 * 1024) / paddedRow.length));
	write(join(home, '.codex/session_index.jsonl'), `${unrelatedRows}${savedRow}\n`);
	const saved = await runHistory(args('capture', cwd, home));
	expect(saved.status, saved.stderr).toBe(0);
	const entries = AgentHistoryRecordSchema.shape.entries.parse(JSON.parse(saved.stdout));
	expect(Object.keys(entries)).toHaveLength(4);
	expect(saved.stdout).not.toContain('secret');
	const payload = join(root, 'payload');
	write(payload, saved.stdout);
	const targetIndex = join(root, 'new-home/.codex/session_index.jsonl');
	write(targetIndex, `${otherRow}\n${JSON.stringify({ id, thread_name: 'Old' })}\n`);
	expect(entries['codex/index']).toBe(`${savedRow}\n`);
	const restored = await runHistory(args('restore', replacement, join(root, 'new-home'), payload));
	expect(restored.status, restored.stderr).toBe(0);
	expect(readFileSync(targetIndex, 'utf8')).toBe(`${otherRow}\n${savedRow}\n`);
	expect(
		readFileSync(join(claudeProject(join(root, 'new-home'), replacement), `${id}.jsonl`), 'utf8'),
	).toBe(text);
	const rollout = readFileSync(join(root, 'new-home/.codex/sessions', codexName), 'utf8');
	expect(rollout).toContain(text);
	expect(rollout).toContain(replacement);
	expect(rollout).not.toContain(cwd);
	const newer = `${rollout}{"type":"message","text":"newer snapshot turn"}\n`;
	const target = join(root, 'new-home/.codex/sessions', codexName);
	write(target, newer);
	const repeated = await runHistory(args('restore', replacement, join(root, 'new-home'), payload));
	expect(repeated.status, repeated.stderr).toBe(0);
	expect(readFileSync(target, 'utf8')).toBe(newer);
	write(payload, '[]');
	const reconciled = await runHistory(
		args('reconcile', replacement, join(root, 'new-home'), payload),
	);
	expect(reconciled.status, reconciled.stderr).toBe(0);
	expect(existsSync(target)).toBe(false);
	expect(readFileSync(targetIndex, 'utf8')).toBe(`${otherRow}\n`);
});

it.each(['shorter', 'equal', 'longer', 'divergent', 'interrupted'] as const)(
	'merges Codex snapshot (%s) after its workdir changes and restores sibling chats',
	async (kind) => {
		const root = temporaryDirectory();
		const home = join(root, 'home');
		const cwd = join(root, 'next');
		const id = '87654321-1234-4234-8234-123456789abc';
		const name = `2026/10/24/rollout-2026-10-24T15-16-17-${id}.jsonl`;
		const path = join(home, '.codex/sessions', name);
		mkdirSync(dirname(path), { recursive: true });
		const common = [
			{ type: 'session_meta', payload: { cwd: '/old', id } },
			{ type: 'turn_context', payload: { cwd: '/old' } },
		];
		const turn = { message: 'saved turn' };
		const newer = { message: 'later snapshot turn' };
		const jsonl = (rows: object[]) => `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`;
		const saved = jsonl([...common, turn]);
		const snapshotTurns = {
			shorter: [],
			equal: [turn],
			longer: [turn, newer],
			divergent: [newer],
			interrupted: [turn, newer],
		};
		const snapshot = jsonl([...common, ...snapshotTurns[kind]]);
		writeFileSync(path, kind === 'interrupted' ? `${snapshot}{"partial":` : snapshot);
		const payload = join(root, 'entries.json');
		const key = `codex/${name}`;
		writeFileSync(payload, JSON.stringify({ [key]: saved, [`claude/${id}.jsonl`]: 'hello\n' }));
		const result = await runHistory(['restore', cwd, 'surface', home, payload, '/']);
		expect(result.status, result.stderr).toBe(0);
		expect(JSON.parse(result.stdout)).toEqual(kind === 'divergent' ? [key] : []);
		expect(readFileSync(join(claudeProject(home, cwd), `${id}.jsonl`), 'utf8')).toBe('hello\n');
		const merged = readFileSync(path, 'utf8');
		if (kind === 'divergent') expect(merged).toBe(snapshot);
		else
			expect(
				merged
					.trimEnd()
					.split('\n')
					.map((line) => JSON.parse(line)),
			).toEqual([
				{ type: 'session_meta', payload: { cwd, id } },
				{ type: 'turn_context', payload: { cwd } },
				turn,
				...(kind === 'longer' || kind === 'interrupted' ? [newer] : []),
			]);
	},
);

it(
	'exports OpenCode parent and child sessions from the surface and imports them into the next surface',
	{ timeout: 15_000 },
	async () => {
		const root = temporaryDirectory();
		const cwd = join(root, 'workspace');
		const home = join(root, 'home');
		const surface = join(root, 'surface');
		mkdirSync(cwd);
		const directory = join(surface, 'data/opencode');
		mkdirSync(directory, { recursive: true });
		const [seed] = await runPythonCases(
			`
import sqlite3, sys
with sqlite3.connect(sys.argv[1]) as db:
    db.execute("CREATE TABLE session(id TEXT, directory TEXT, time_created INTEGER)")
    db.executemany("INSERT INTO session VALUES (?, ?, ?)", [
        ("ses_parent", sys.argv[2], 1), ("ses_child", sys.argv[2], 2), ("ses_other", "/other", 3)])
    db.execute("CREATE TABLE message(id TEXT, session_id TEXT)")
    db.execute("CREATE TABLE part(id TEXT, session_id TEXT)")
    db.execute("CREATE TABLE auth(secret TEXT)")
    db.execute("INSERT INTO auth VALUES ('provider-secret')")
`,
			[{ argv: [join(directory, 'opencode.db'), cwd] }],
		);
		expect(seed.status, seed.stderr).toBe(0);
		const cli = join(root, 'opencode');
		writeFileSync(
			cli,
			`#!/usr/bin/env python3
import json, os, pathlib, sys
assert sys.argv[1] == "--pure"
if sys.argv[2] == "export":
    print(json.dumps({"info": {"id": sys.argv[3], "directory": os.getcwd()}, "messages": ["chat text"]}))
else:
    assert sys.argv[2] == "import"
    data = json.loads(pathlib.Path(sys.argv[3]).read_text())
    assert data["info"]["directory"] == os.getcwd()
    dest = pathlib.Path(os.environ["XDG_DATA_HOME"])
    dest.mkdir(parents=True, exist_ok=True)
    (dest / data["info"]["id"]).write_text(data["messages"][0])
    print("Imported session:", data["info"]["id"])
`,
		);
		chmodSync(cli, 0o700);
		const env = { PATH: `${root}:/usr/bin:/bin` };
		const saved = await runHistory(['capture', cwd, surface, home, '', '/'], env);
		expect(saved.status, saved.stderr).toBe(0);
		const keys = ['surface/ses_parent', 'surface/ses_child'];
		expect(JSON.parse(saved.stdout)).toEqual(Object.fromEntries(keys.map((key) => [key, null])));
		const payload = join(root, 'transfer.json');
		writeFileSync(payload, JSON.stringify(keys));
		const batch = await runHistory(['export', cwd, surface, home, payload, '/'], env);
		expect(batch.status, batch.stderr).toBe(0);
		expect(batch.stdout).not.toContain('provider-secret');
		writeFileSync(payload, batch.stdout);
		const next = join(root, 'next-surface');
		const restored = await runHistory(['restore', cwd, next, home, payload, '/'], env);
		expect(restored.status, restored.stderr).toBe(0);
		expect(readFileSync(join(next, 'data/ses_child'), 'utf8')).toBe('chat text');
		const baselineFile = join(root, 'fingerprints.json');
		writeFileSync(baselineFile, '{}');
		const checkpointArgs = ['checkpoint', cwd, surface, home, baselineFile, '/'];
		const first = await runHistory(checkpointArgs, env);
		expect(first.status, first.stderr).toBe(0);
		const firstDelta = JSON.parse(first.stdout) as {
			fingerprints: Record<string, string>;
			changed: Record<string, string>;
		};
		expect(Object.keys(firstDelta.changed)).toHaveLength(2);
		writeFileSync(baselineFile, JSON.stringify({ fingerprints: firstDelta.fingerprints }));
		writeFileSync(cli, '#!/bin/sh\nexit 1\n');
		const unchanged = await runHistory(checkpointArgs, env);
		expect(unchanged.status, unchanged.stderr).toBe(0);
		expect(JSON.parse(unchanged.stdout)).toEqual({
			changed: {},
			fingerprints: firstDelta.fingerprints,
		});
		writeFileSync(cli, '#!/bin/sh\necho "Failed importing ses_parent"\n');
		const argv = ['restore', cwd, next, home, payload, '/'];
		const [failed, unavailable] = await runPythonCases(AGENT_HISTORY_PROGRAM, [
			{ argv, env },
			{ argv, env: { PATH: join(root, 'empty-bin') } },
		]);
		expect(failed.status, failed.stderr).toBe(0);
		expect(JSON.parse(failed.stdout)).toEqual(keys);
		expect(unavailable.status, unavailable.stderr).toBe(0);
		expect(JSON.parse(unavailable.stdout)).toEqual(['surface/ses_parent', 'surface/ses_child']);
		writeFileSync(payload, JSON.stringify(['surface/ses_child']));
		const reconciled = await runHistory(['reconcile', cwd, surface, home, payload, '/'], env);
		expect(reconciled.status, reconciled.stderr).toBe(0);
		const [remaining] = await runPythonCases(
			`import json, sqlite3, sys
with sqlite3.connect(sys.argv[1]) as db:
    print(json.dumps([row[0] for row in db.execute("SELECT id FROM session ORDER BY id")]))`,
			[{ argv: [join(directory, 'opencode.db')] }],
		);
		expect(remaining.status, remaining.stderr).toBe(0);
		expect(JSON.parse(remaining.stdout)).toEqual(['ses_child', 'ses_other']);
	},
);

async function savedHistory() {
	const bucket = new MemoryBucket();
	const owner = makeSession({ editor_sandbox_sharing: 'exclusive' });
	const key = paths
		.project(owner.project_id)
		.notebook(owner.notebook_id)
		.agentHistory(owner.user_id);
	const entries = { 'opencode/ses_one': 'original export' };
	const record = { session: owner.session_id, workdir: '/workspace', entries };
	await bucket.put(key, JSON.stringify(record));
	const { instance } = makeFakeSandbox();
	const read = async () => AgentHistoryRecordSchema.parse(await (await bucket.get(key))!.json());
	const replacement = { ...owner, session_id: createSessionId() };
	const sessions = new SessionService(bucket);
	const history = new NotebookAgentHistory(bucket, sessions);
	const claimKey = paths.editorClaim(owner.project_id, owner.notebook_id);
	await sessions.claimEditor(
		owner.project_id,
		owner.notebook_id,
		replacement.session_id,
		'exclusive',
	);
	const restore = (sandbox = instance) => history.restoreAndClaim(replacement, sandbox, workspace);
	const capture = (reason: 'checkpoint' | 'stop' = 'checkpoint') =>
		history.save(owner, instance, reason);
	return {
		bucket,
		owner,
		key,
		instance,
		record,
		read,
		replacement,
		restore,
		capture,
		history,
		claimKey,
	};
}

it('checks ownership before transferring private bytes to the replacement', async () => {
	const f = await savedHistory();
	const write = vi.spyOn(f.instance, 'writeFiles');
	await f.bucket.delete(f.claimKey);
	await expect(f.restore()).rejects.toThrow('editor claim');
	expect(write).not.toHaveBeenCalled();
	expect(await f.read()).toEqual(f.record);
});

it.each(['{broken', '{"entries":null}'])(
	'repairs an invalid record and saves new chats',
	async (body) => {
		const f = await savedHistory();
		const { etag } = await f.bucket.put(f.key, body);
		const put = vi.spyOn(f.bucket, 'put');
		await f.restore();
		expect(put).toHaveBeenCalledWith(f.key, expect.any(String), { onlyIfEtagMatches: etag });
		const entries = { 'claude/thread': 'first new turn' };
		vi.spyOn(f.instance, 'exec').mockResolvedValue(execResult(true, JSON.stringify(entries), ''));
		await f.history.save(f.replacement, f.instance, 'stop');
		expect((await f.read()).entries).toEqual(entries);
	},
);

it('does not reset history after a transient storage body read error', async () => {
	const f = await savedHistory();
	const previous = (await f.bucket.get(f.key))!;
	vi.spyOn(f.bucket, 'get').mockResolvedValueOnce({
		...previous,
		json: async () => {
			throw new TypeError('network unavailable');
		},
	});
	await f.restore();
	expect(await f.read()).toEqual(f.record);
});

it('cleans up an incomplete staging write and keeps the last checkpoint for retry', async () => {
	const f = await savedHistory();
	const write = vi
		.spyOn(f.instance, 'writeFiles')
		.mockRejectedValueOnce(new Error('upload interrupted'));
	const exec = vi.spyOn(f.instance, 'exec').mockResolvedValue(execResult(true, '[]', ''));

	await f.restore();
	const file = write.mock.calls[0][0][0].path;
	expect(exec).toHaveBeenCalledWith(`rm -f '${file}'`, expect.anything());
	expect(await f.read()).toMatchObject({
		session: f.replacement.session_id,
		entries: f.record.entries,
		deferred: Object.keys(f.record.entries),
	});
	await f.restore();
	expect(await f.read()).toMatchObject({
		session: f.replacement.session_id,
		entries: f.record.entries,
	});
});

it.each(['{', 'null', '{"claude/thread":42}'])(
	'keeps the last checkpoint on invalid capture output %s',
	async (output) => {
		const f = await savedHistory();
		vi.spyOn(f.instance, 'exec').mockResolvedValue(execResult(true, output, ''));
		await expect(f.capture('stop')).rejects.toThrow();
		expect(await f.read()).toEqual(f.record);
	},
);

it('discards an in-flight checkpoint when a new editor takes ownership', async () => {
	const f = await savedHistory();
	const next = makeFakeSandbox({ execResult: execResult(true, '[]', '') }).instance;
	const exec = vi.spyOn(f.instance, 'exec').mockImplementationOnce(async () => {
		await f.restore(next);
		return execResult(true, '{"claude/thread":"superseded"}', '');
	});
	await f.capture('stop');
	expect(exec).toHaveBeenCalledOnce();
	expect(await f.read()).toMatchObject({
		session: f.replacement.session_id,
		entries: f.record.entries,
	});
});

it('retains a deferred OpenCode export when another harness checkpoints', async () => {
	const f = await savedHistory();
	const exec = vi
		.spyOn(f.instance, 'exec')
		.mockResolvedValue(execResult(true, '["opencode/ses_one"]', ''));
	await f.restore();
	exec.mockResolvedValue(execResult(true, '{"claude/thread":"new turn"}', ''));
	await f.history.save(f.replacement, f.instance, 'stop');
	expect((await f.read()).entries).toEqual({ ...f.record.entries, 'claude/thread': 'new turn' });
});

it('preserves the stored copy of a failed import while saving other chats and retries it on restore', async () => {
	const f = await savedHistory();
	const failed = 'opencode/ses_one';
	const sibling = 'opencode/ses_two';
	const original = { ...f.record.entries, [sibling]: 'second chat' };
	await f.bucket.put(f.key, JSON.stringify({ ...f.record, entries: original }));
	f.instance.execInput = async () => execResult(true, JSON.stringify([failed]), '');
	await f.restore();
	expect(await f.read()).toMatchObject({ session: f.replacement.session_id, deferred: [failed] });
	f.instance.execInput = async (_cmd, bytes) => {
		expect(JSON.parse(new TextDecoder().decode(bytes))).toMatchObject({ deferred: [failed] });
		return execResult(
			true,
			JSON.stringify({ [failed]: 'partial import', [sibling]: 'new turn' }),
			'',
		);
	};
	await f.history.save(f.replacement, f.instance, 'stop');
	const saved = { ...original, [sibling]: 'new turn' };
	expect((await f.read()).entries).toEqual(saved);
	f.instance.execInput = async (_cmd, bytes) => {
		expect(JSON.parse(new TextDecoder().decode(bytes))).toEqual(saved);
		return execResult(true, '[]', '');
	};
	await f.restore();
	expect((await f.read()).deferred).toEqual([]);
});

it('fences checkpoints that finish or start after a successful final save', async () => {
	const f = await savedHistory();
	const started = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	f.instance.execInput = async () => {
		started.resolve();
		await release.promise;
		return execResult(true, '{"changed":{},"fingerprints":{}}', '');
	};
	const beforeStop = f.capture();
	await started.promise;
	const queued = f.capture();
	const entries = { 'claude/thread': 'final turn' };
	vi.spyOn(f.instance, 'exec').mockResolvedValue(execResult(true, JSON.stringify(entries), ''));
	await f.capture('stop');
	release.resolve();
	await Promise.all([beforeStop, queued, f.capture()]);
	expect(await f.read()).toMatchObject({ session: null, entries });
});

it('keeps a complete last JSONL record without a newline and rejects an oversized capture as a whole', async () => {
	const root = temporaryDirectory();
	const cwd = join(root, 'notebook');
	const home = join(root, 'home');
	const project = claudeProject(home, cwd);
	mkdirSync(project, { recursive: true });
	const id = '87654321-1234-4234-8234-123456789abc';
	const file = join(project, `${id}.jsonl`);
	const text = '{"message":"last turn"}';
	writeFileSync(file, text);
	const capture = () => runHistory(['capture', cwd, join(root, 'surface'), home, '', '/']);
	const result = await capture();
	expect(result.status, result.stderr).toBe(0);
	expect(JSON.parse(result.stdout)).toEqual({ [`claude/${id}.jsonl`]: `${text}\n` });
	truncateSync(file, 16 * 1024 * 1024 + 1);
	const oversized = await capture();
	expect(oversized.status).not.toBe(0);
	expect(oversized.stderr).toContain('exceeds capture limit');
	expect(oversized.stdout).toBe('');
});

it('counts unavailable harness history against the notebook limit on subsequent saves', async () => {
	const f = await savedHistory();
	const deferred = Object.keys(f.record.entries);
	await f.bucket.put(f.key, JSON.stringify({ ...f.record, deferred }));
	const entries = Object.fromEntries(
		Array.from({ length: 1024 }, (_, n) => [`surface/ses_${n}`, '{}']),
	);
	const exec = vi.spyOn(f.instance, 'exec').mockResolvedValue(
		execResult(
			true,
			JSON.stringify({
				changed: entries,
				fingerprints: Object.fromEntries(Object.keys(entries).map((key) => [key, '0'.repeat(64)])),
			}),
			'',
		),
	);
	await expect(f.capture()).rejects.toThrow(/limit/);
	expect((await f.read()).entries).toEqual(f.record.entries);
	delete entries['surface/ses_1023'];
	exec.mockResolvedValue(
		execResult(
			true,
			JSON.stringify({
				changed: entries,
				fingerprints: Object.fromEntries(Object.keys(entries).map((key) => [key, '0'.repeat(64)])),
			}),
			'',
		),
	);
	await f.capture();
	expect(Object.keys((await f.read()).entries)).toHaveLength(1024);
});

it('preserves the checkpoint when storage fails and publishes the new turn on retry', async () => {
	const f = await savedHistory();
	const entries = { 'opencode/ses_one': 'new export' };
	vi.spyOn(f.instance, 'exec').mockResolvedValue(execResult(true, JSON.stringify(entries), ''));
	vi.spyOn(f.bucket, 'put').mockRejectedValueOnce(new Error('storage unavailable'));
	await expect(f.capture('stop')).rejects.toThrow('storage unavailable');
	expect(await f.read()).toEqual(f.record);
	await f.capture('stop');
	expect((await f.read()).entries).toEqual(entries);
});

it('leaves the replacement unclaimed if a transcript is deleted during restore', async () => {
	const f = await savedHistory();
	const newer = { ...f.record, entries: {} };
	vi.spyOn(f.instance, 'exec').mockImplementationOnce(async () => {
		await f.bucket.put(f.key, JSON.stringify(newer));
		return execResult(true, '[]', '');
	});
	await f.restore();
	expect(await f.read()).toEqual(newer);
	const fresh = makeFakeSandbox();
	await f.restore(fresh.instance);
	expect(fresh.calls.writeFile).toHaveLength(0);
	expect(await f.read()).toMatchObject({ session: f.replacement.session_id, entries: {} });
});

it('retains every entry in an unconfirmed batch when staging cleanup fails', async () => {
	const f = await savedHistory();
	vi.spyOn(f.instance, 'exec')
		.mockResolvedValueOnce(execResult(true, '[]', ''))
		.mockResolvedValueOnce(execResult(false, '', 'cleanup failed'));
	await f.restore();
	expect(await f.read()).toMatchObject({
		session: f.replacement.session_id,
		deferred: Object.keys(f.record.entries),
	});
});

it('leaves an unchanged checkpoint alone and advances the revision on stop', async () => {
	const f = await savedHistory();
	await f.bucket.put(f.key, JSON.stringify({ ...f.record, checkpoint: 'previous' }));
	vi.spyOn(f.instance, 'exec')
		.mockResolvedValueOnce(
			execResult(
				true,
				JSON.stringify({
					changed: f.record.entries,
					fingerprints: { 'opencode/ses_one': '0'.repeat(64) },
				}),
				'',
			),
		)
		.mockResolvedValue(execResult(true, JSON.stringify(f.record.entries), ''));
	const put = vi.spyOn(f.bucket, 'put');
	await f.capture('checkpoint');
	expect(put).not.toHaveBeenCalled();
	await f.capture('stop');
	expect(await f.read()).toEqual({
		...f.record,
		session: null,
		checkpoint: expect.any(String),
		captured_at: expect.any(String),
	});
});

it('leaves the last record intact when the editor claim changes during restore', async () => {
	const f = await savedHistory();
	vi.spyOn(f.instance, 'exec').mockImplementationOnce(async () => {
		await f.bucket.delete(f.claimKey);
		return execResult(true, '[]', '');
	});
	await expect(f.restore()).rejects.toThrow('editor claim');
	expect(await f.read()).toEqual(f.record);
});

it('skips a root-mounted workspace even when the notebook runs from a subtree', async () => {
	const f = await savedHistory();
	const exec = vi.spyOn(f.instance, 'exec');
	await f.history.restoreAndClaim(
		f.replacement,
		f.instance,
		sandboxWorkspaceLayout('/', 'subtree'),
	);
	expect(exec).not.toHaveBeenCalled();
	expect(await f.read()).toEqual(f.record);
});

it('restores for the reserved replacement only after takeover is ready', async () => {
	const f = await savedHistory();
	const { owner, replacement } = f;
	const now = new Date().toISOString();
	const reserve = (phase: 'draining' | 'ready', requestedBy = replacement.user_id) =>
		f.bucket.put(
			f.claimKey,
			JSON.stringify({
				session_id: owner.session_id,
				sharing: 'exclusive',
				claimed_at: now,
				transfer: {
					takeover_id: 'takeover',
					requested_by: requestedBy,
					expected_activity: 'idle',
					phase,
					requested_at: now,
					replacement_session_id: replacement.session_id,
				},
			}),
		);
	const write = vi.spyOn(f.instance, 'writeFiles');
	await reserve('draining');
	await expect(f.restore()).rejects.toMatchObject({ code: 'TAKEOVER_IN_PROGRESS' });
	await reserve('ready', uid('other-user'));
	await expect(f.restore()).rejects.toMatchObject({ code: 'TAKEOVER_IN_PROGRESS' });
	await reserve('ready');
	await expect(f.history.restoreAndClaim(owner, f.instance, workspace)).rejects.toThrow(
		'editor claim',
	);
	expect(write).not.toHaveBeenCalled();
	vi.spyOn(f.instance, 'exec').mockResolvedValue(execResult(true, '[]', ''));
	await f.restore();
	expect((await f.read()).session).toBe(replacement.session_id);
});

it('initializes the sandbox home even before the first chat exists', async () => {
	const f = await savedHistory();
	await f.bucket.delete(f.key);
	const home = vi.fn(async () => '/home/appuser');
	f.instance.getHomeDirectory = home;
	await f.restore();
	expect(home).toHaveBeenCalledOnce();
	expect((await f.read()).entries).toEqual({});
});

it('imports OpenCode sessions in order across separately timed commands', async () => {
	const f = await savedHistory();
	const entries = Object.fromEntries(
		Array.from({ length: 8 }, (_, i) => [`surface/ses_${i}`, '{}']),
	);
	await f.bucket.put(f.key, JSON.stringify({ ...f.record, entries }));
	const batches: string[][] = [];
	f.instance.execInput = vi.fn(async (_cmd, bytes) => {
		const payload = AgentHistoryRecordSchema.shape.entries.parse(
			JSON.parse(new TextDecoder().decode(bytes)),
		);
		const keys = Object.keys(payload);
		batches.push(keys);
		return execResult(true, JSON.stringify(keys), '');
	});
	await f.restore();
	expect(batches.map((batch) => batch.length)).toEqual([3, 3, 2]);
	expect(batches.flat()).toEqual(Object.keys(entries));
	expect((await f.read()).deferred).toEqual(Object.keys(entries));
});

it.each(['bytes', 'entries'] as const)(
	'rejects over-limit %s from sandbox stdout without deferred history',
	async (limit) => {
		const f = await savedHistory();
		const entries =
			limit === 'bytes'
				? { chat: 'x'.repeat(16 * 1024 * 1024 + 1) }
				: Object.fromEntries(Array.from({ length: 1025 }, (_, i) => [`chat-${i}`, '']));
		vi.spyOn(f.instance, 'exec').mockResolvedValue(execResult(true, JSON.stringify(entries), ''));
		await expect(f.capture('stop')).rejects.toThrow('limit');
		expect(await f.read()).toEqual(f.record);
	},
);

it('reuses an unchanged checkpoint without reading or rewriting its stored body', async () => {
	const f = await savedHistory();
	const fingerprints = { 'opencode/ses_one': '0'.repeat(64) };
	const inputs: unknown[] = [];
	f.instance.execInput = async (_cmd, bytes) => {
		inputs.push(JSON.parse(new TextDecoder().decode(bytes)));
		return execResult(
			true,
			JSON.stringify({ changed: inputs.length === 1 ? f.record.entries : {}, fingerprints }),
			'',
		);
	};
	await f.capture();
	const get = vi.spyOn(f.bucket, 'get');
	const put = vi.spyOn(f.bucket, 'put');
	await f.capture();
	expect(get).toHaveBeenCalledExactlyOnceWith(f.key, { ifNoneMatch: expect.any(String) });
	expect(put).not.toHaveBeenCalled();
	expect(inputs).toEqual([{ fingerprints: {} }, { fingerprints }]);
});

it('runs one fresh checkpoint for requests received after the current read', async () => {
	const f = await savedHistory();
	const started = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	let calls = 0;
	f.instance.execInput = async () => {
		const turn = ++calls;
		if (turn === 1) {
			started.resolve();
			await release.promise;
		}
		return execResult(
			true,
			JSON.stringify({
				changed: { chat: String(turn) },
				fingerprints: { chat: String(turn).repeat(64) },
			}),
			'',
		);
	};
	const first = f.capture();
	await started.promise;
	const next = [f.capture(), f.capture()];
	release.resolve();
	await Promise.all([first, ...next]);
	expect(calls).toBe(2);
	expect((await f.read()).entries).toEqual({ chat: '2' });
});

it.each([true, false])(
	'publishes OpenCode exports only after all timed batches succeed (success=%s)',
	async (success) => {
		const f = await savedHistory();
		const keys = Array.from({ length: 8 }, (_, i) => `opencode/ses_${i}`);
		vi.spyOn(f.instance, 'exec').mockResolvedValue(
			execResult(true, JSON.stringify(Object.fromEntries(keys.map((k) => [k, null]))), ''),
		);
		const batches: string[][] = [];
		f.instance.execInput = async (_cmd, input, opts) => {
			expect(opts?.timeout).toBe(120000);
			const batch = JSON.parse(new TextDecoder().decode(input)) as string[];
			batches.push(batch);
			if (!success && batches.length === 3) throw new Error('last export failed');
			return execResult(
				true,
				JSON.stringify(Object.fromEntries(batch.map((k) => [k, 'export']))),
				'',
			);
		};
		if (success) {
			await f.capture('stop');
			expect(Object.keys((await f.read()).entries)).toEqual(keys);
		} else {
			await expect(f.capture('stop')).rejects.toThrow('last export failed');
			expect(await f.read()).toEqual(f.record);
		}
		expect(batches.map((b) => b.length)).toEqual([3, 3, 2]);
	},
);

it.each([
	['prior', '2100-01-01', false, true],
	['prior', '2100-01-01', false, false],
	['different-older', '2000-01-01', false, true],
	['newer', '2100-01-01', true, true],
] as const)(
	'reconciles deleted chats according to snapshot provenance (%s, %s, keep=%s, previously saved=%s)',
	async (snapshotId, date, keep, previouslySaved) => {
		const f = await savedHistory();
		const root = temporaryDirectory();
		const home = join(root, 'home');
		const cwd = join(root, 'workspace');
		const dir = claudeProject(home, cwd);
		mkdirSync(dir, { recursive: true });
		const name = '87654321-1234-4234-8234-123456789abc.jsonl';
		const content = '{"message":"deleted"}\n';
		writeFileSync(join(dir, name), content);
		const otherProject = claudeProject(home, join(root, 'other-workspace'));
		mkdirSync(otherProject, { recursive: true });
		writeFileSync(join(otherProject, name), content);
		await f.bucket.put(
			f.key,
			JSON.stringify({
				...f.record,
				entries: previouslySaved ? { [`claude/${name}`]: content } : {},
				snapshot_id: 'prior',
			}),
		);
		f.instance.execInput = async () => execResult(true, '{"changed":{},"fingerprints":{}}', '');
		await f.capture();
		expect((await f.read()).entries).toEqual({});
		f.instance.execInput = async (cmd, input) => {
			expect(cmd).toContain("'reconcile'");
			const payload = join(root, 'keep.json');
			writeFileSync(payload, input);
			const cleaned = await runHistory([
				'reconcile',
				cwd,
				join(root, 'surface'),
				home,
				payload,
				'/',
			]);
			return execResult(cleaned.status === 0, cleaned.stdout, cleaned.stderr);
		};
		await f.history.restoreAndClaim(f.replacement, f.instance, workspace, {
			snapshot_id: snapshotId,
			captured_at: `${date}T00:00:00.000Z`,
		});
		expect((await f.read()).session).toBe(f.replacement.session_id);
		expect(readFileSync(join(otherProject, name), 'utf8')).toBe(content);
		const captured = await runHistory(['capture', cwd, join(root, 'surface'), home, '', '/']);
		expect(captured.status, captured.stderr).toBe(0);
		expect(
			Object.keys(AgentHistoryRecordSchema.shape.entries.parse(JSON.parse(captured.stdout))),
		).toHaveLength(keep ? 1 : 0);
	},
);
